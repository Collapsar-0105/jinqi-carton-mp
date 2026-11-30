const app = getApp()
const C = require('../../utils/constants.js')

const GROUP_MODES = ['按客户', '按工艺', '按箱型', '不分类']
// 只有这个客户的系列按 '-' 再拆一层（许昌恒尔：-前=系列，-后=次级分类）
const SPLIT_CUSTOMER = '许昌恒尔'
const SORT_MODES = ['客户-系列', '编号', '名称', '销量（高→低）', '最近下单', '最近更新']

Page({
  data: {
    fontClass: '',
    keyword: '',
    total: 0,
    count: 0,
    sections: [],
    groupModes: GROUP_MODES,
    groupIndex: 0,
    sortModes: SORT_MODES,
    sortIndex: 0,
    openGroups: {},
    seriesOpen: {},
    subOpen: {},
    dragging: false,
    dragKind: '',
    dragIndex: -1,
    dragDelta: 0,
    dragTarget: -1
  },

  onShow() {
    if (wx.getStorageSync('role') === 'worker') { wx.switchTab({ url: '/pages/orders/orders' }); return } // __workerGuard
    const tb = this.getTabBar && this.getTabBar()
    if (tb) tb.setData({ selected: 1 })
    this.setData({ fontClass: app.getFontClass(), undoLabel: app.undoLabel() })
    this.load()
  },

  // 统计每个产品的销量和最近下单
  buildStats() {
    const stat = {}
    app.getAllOrders().forEach(o => {
      (o.items || []).forEach(it => {
        const id = it.productId
        if (!id) return
        if (!stat[id]) stat[id] = { qty: 0, last: '' }
        // 销量只算已送货数量：没送出去的库存不算销量
        stat[id].qty += Number(it.deliveredQty) || 0
        const d = o.createdAt || ''
        if (d > stat[id].last) stat[id].last = d
      })
    })
    return stat
  },

  load() {
    const kw = this.data.keyword
    const all = app.getProducts()
    const stats = this.buildStats()

    const list = all
      .filter(p => app.matchKeywords(app.productSearchText(p), kw))
      .map(p => {
        const size = p.sizeL ? p.sizeL + '×' + p.sizeW + '×' + p.sizeH + 'mm' : ''
        const st = stats[p.id] || { qty: 0, last: '' }
        return Object.assign({}, p, {
          summary: [p.craft || '草箱', p.boxType, p.flute, size]
            .filter(Boolean).join(' · '),
          customerText: (p.customers && p.customers.length) ? p.customers.join('、') : '',
          outsourceLabel: (p.outsource && p.outsource.mode) ? (p.outsource.mode + (p.outsource.supplier ? ' · ' + p.outsource.supplier : '')) : '',
          salesQty: st.qty,
          lastOrder: st.last,
          idleWarn: st.last ? Math.floor((new Date(app.today()) - new Date(st.last)) / 86400000) > 365 : false,
          })
      })

    const sortIndex = this.data.sortIndex
    list.sort((a, b) => {
      if (sortIndex === 0) return app.compareProductCustomerSeries(a, b)
      if (sortIndex === 1) return String(a.id).localeCompare(String(b.id))
      if (sortIndex === 2) return String(a.name).localeCompare(String(b.name), 'zh')
      if (sortIndex === 3) return b.salesQty - a.salesQty
      if (sortIndex === 4) return String(b.lastOrder || '').localeCompare(String(a.lastOrder || ''))
      if (sortIndex === 5) return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      return String(a.id).localeCompare(String(b.id))
    })

    const groupIndex = this.data.groupIndex
    const openGroups = this.data.openGroups || {}
    const seriesOpen = this.data.seriesOpen || {}
    const subOpen = this.data.subOpen || {}
    // 搜索时自动展开，否则结果都被折叠着看不见
    const searching = !!String(this.data.keyword || '').trim()

    // 一组产品按系列再分组：有系列的在前（按名称），没系列的放最后
    // 手动排序的保存顺序（本机）：
    //   product_series_order: { 客户名: [系列标题...] }
    //   product_sub_order:    { 客户名|系列标题: [二级标题...] }
    const seriesOrderMap = wx.getStorageSync('product_series_order') || {}
    const subOrderMap = wx.getStorageSync('product_sub_order') || {}
    const sortBySaved = (arr, saved, nameOf) => {
      if (!saved || !saved.length) return arr
      const pos = {}
      saved.forEach((n, i) => { pos[n] = i })
      return arr.slice().sort((a, b) => {
        const ia = pos[nameOf(a)]
        const ib = pos[nameOf(b)]
        const ha = ia === undefined
        const hb = ib === undefined
        if (ha && hb) return 0
        if (ha) return 1
        if (hb) return -1
        return ia - ib
      })
    }

    const splitSeries = (items, prefix, splitSub, scopeName) => {
      // 许昌恒尔按 '-' 前段归组；其他客户用完整系列
      const keyOf = p => {
        const str = String(p.series || '')
        if (!splitSub) return str
        const i = str.indexOf('-')
        return i > 0 ? str.slice(0, i) : str
      }
      const map = {}
      const order = []
      items.forEach(p => {
        const s = keyOf(p)
        if (!(s in map)) { map[s] = []; order.push(s) }
        map[s].push(p)
      })
      order.sort((a, b) => {
        if (!a !== !b) return a ? -1 : 1
        return String(a).localeCompare(String(b), 'zh-Hans-CN')
      })
      const built = order.map(s => {
        const key = prefix + '|s:' + s
        const group = map[s]
        const scope = scopeName + '|' + (s || '')
        if (!splitSub) {
          return { title: s || '【散单】', scope, key, items: group, count: group.length, collapsed: searching ? false : !seriesOpen[key] }
        }
        // 第二层：'-' 后段
        const smap = {}
        const sorder = []
        group.forEach(p => {
          const raw = String(p.series || '')
          const i = raw.indexOf('-')
          const sub = i > 0 ? raw.slice(i + 1) : ''
          if (!(sub in smap)) { smap[sub] = []; sorder.push(sub) }
          smap[sub].push(p)
        })
        sorder.sort((a, b) => {
          if (!a !== !b) return a ? -1 : 1
          return String(a).localeCompare(String(b), 'zh-Hans-CN')
        })
        let subs = sorder.map(sub => {
          const skey = key + '|sub:' + sub
          return {
            title: sub || '【未分类】',
            key: skey,
            items: smap[sub],
            count: smap[sub].length,
            collapsed: searching ? false : !subOpen[skey]
          }
        })
        // 整组都没有 '-' 时不插子层（用拆分前的原值判断）
        if (sorder.length === 1 && !sorder[0]) {
          return { title: s || '【散单】', scope, key, items: group, count: group.length, collapsed: searching ? false : !seriesOpen[key] }
        }
        // 二级分类按手动保存的顺序排
        subs = sortBySaved(subs, subOrderMap[scopeName + '|' + (s || '')], x => x.title)
        return { title: s || '【散单】', scope, key, count: group.length, collapsed: searching ? false : !seriesOpen[key], subs }
      })
      // 系列按手动保存的顺序排
      return sortBySaved(built, seriesOrderMap[scopeName], x => x.title)
    }

    let sections = []

    if (groupIndex === 3) {
      sections = [{ title: '全部产品', key: 'all', series: [{ title: '', key: 'all|all', items: list, collapsed: false }] }]
    } else if (groupIndex === 0) {
      const rawCustomers = app.getCustomers().map(c => c.name)
      // 客户分组顺序：按用户长按拖拽保存的顺序排，没排过的接在后面
      const savedOrder = wx.getStorageSync('product_customer_order') || []
      const customers = rawCustomers.slice().sort((a, b) => {
        const ia = savedOrder.indexOf(a)
        const ib = savedOrder.indexOf(b)
        if (ia < 0 && ib < 0) return 0
        if (ia < 0) return 1
        if (ib < 0) return -1
        return ia - ib
      })
      const used = {}
      customers.forEach(name => {
        const items = list.filter(p => (p.customers || []).indexOf(name) > -1)
        if (items.length) {
          used[name] = true
          sections.push({ title: name, key: 'c:' + name, series: splitSeries(items, 'c:' + name, name === SPLIT_CUSTOMER, name) })
        }
      })
      const orphans = list.filter(p => !p.customers || p.customers.length === 0 ||
        p.customers.every(c => !used[c]))
      if (orphans.length) sections.push({ title: '未挂客户', key: 'none', series: splitSeries(orphans, 'none', false, '未挂客户') })
    } else {
      const keyOf = groupIndex === 1
        ? (p => p.craft || '草箱')
        : (p => p.boxType || '未填箱型')
      const map = {}
      list.forEach(p => {
        const k = keyOf(p)
        if (!map[k]) map[k] = []
        map[k].push(p)
      })
      sections = Object.keys(map).sort().map(k => ({
        title: k,
        key: k,
        series: [{ title: '', key: k + '|all', items: map[k], collapsed: false }]
      }))
    }

    sections = sections.map(s => {
      const count = (s.series || []).reduce((n, ser) => n + (ser.count || (ser.items || []).length || 0), 0)
      return Object.assign({}, s, { collapsed: searching ? false : !openGroups[s.key], count })
    })

    this.setData({ sections, count: list.length, total: all.length })
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.load())
  },

  onGroup(e) {
    this.setData({ groupIndex: Number(e.detail.value) }, () => this.load())
  },

  onSort(e) {
    this.setData({ sortIndex: Number(e.detail.value) }, () => this.load())
  },

  // ===== 长按拖拽排序：客户 / 系列 / 二级分类 =====
  _beginDrag(kind, e, selector, extra) {
    const index = Number(e.currentTarget.dataset.index)
    const touch = (e.touches && e.touches[0]) || {}
    if (!Number.isFinite(index) || index < 0) return
    this._suppressTap = true
    wx.createSelectorQuery()
      .selectAll(selector)
      .boundingClientRect(rects => {
        if (!rects || rects.length < 2) { this._suppressTap = false; return }
        const pitch = rects[1].top - rects[0].top || 0
        if (!pitch) { this._suppressTap = false; return }
        this._drag = Object.assign({ kind, index, pitch, startY: touch.clientY || 0 }, extra || {})
        this.setData({ dragging: true, dragKind: kind, dragIndex: index, dragDelta: 0, dragTarget: index })
      })
      .exec()
  },

  onDragStart(e) {
    // 客户层：先全部收起并重渲染，保证每个标题等高
    this.setData({ openGroups: {}, seriesOpen: {}, subOpen: {} }, () => {
      this.load()
      setTimeout(() => this._beginDrag('customer', e, '.group-title'), 60)
    })
  },

  onSeriesDragStart(e) {
    const section = e.currentTarget.dataset.section
    const scope = e.currentTarget.dataset.scope
    // 收起系列下的子层，系列标题保持可见且等高
    this.setData({ seriesOpen: {}, subOpen: {} }, () => {
      this.load()
      setTimeout(() => this._beginDrag('series', e, '.series-title', { section, scope }), 60)
    })
  },

  onSubDragStart(e) {
    const section = e.currentTarget.dataset.section
    const series = e.currentTarget.dataset.series
    const scope = e.currentTarget.dataset.scope
    this._beginDrag('sub', e, '.sub-title', { section, series, scope })
  },

  onDragMove(e) {
    const d = this._drag
    if (!d) return
    const y = (e.touches && e.touches[0] && e.touches[0].clientY) || 0
    const delta = y - d.startY
    let max = this.data.sections.length - 1
    if (d.kind === 'series') {
      const sec = (this.data.sections || []).find(s => s.key === d.section)
      max = ((sec && sec.series) || []).length - 1
    } else if (d.kind === 'sub') {
      const sec = (this.data.sections || []).find(s => s.key === d.section)
      const ser = sec && (sec.series || []).find(x => x.key === d.series)
      max = ((ser && ser.subs) || []).length - 1
    }
    let target = Math.round(d.index + delta / d.pitch)
    target = Math.max(0, Math.min(max, target))
    this.setData({ dragDelta: delta, dragTarget: target })
  },

  onDragEnd() {
    const d = this._drag
    if (!d) { this._suppressTap = false; return }
    const target = this.data.dragTarget
    this._drag = null
    if (d.kind === 'customer') {
      const arr = this.data.sections.slice()
      const moved = arr.splice(d.index, 1)[0]
      arr.splice(target, 0, moved)
      const keys = arr.filter(s => String(s.key).indexOf('c:') === 0).map(s => String(s.key).slice(2))
      try { wx.setStorageSync('product_customer_order', keys) } catch (e) {}
    } else if (d.kind === 'series') {
      const sec = (this.data.sections || []).find(s => s.key === d.section)
      if (sec) {
        const arr = (sec.series || []).slice()
        const moved = arr.splice(d.index, 1)[0]
        arr.splice(target, 0, moved)
        const saved = wx.getStorageSync('product_series_order') || {}
        saved[d.scope] = arr.map(x => x.title)
        try { wx.setStorageSync('product_series_order', saved) } catch (e) {}
      }
    } else if (d.kind === 'sub') {
      const sec = (this.data.sections || []).find(s => s.key === d.section)
      const ser = sec && (sec.series || []).find(x => x.key === d.series)
      if (ser) {
        const arr = (ser.subs || []).slice()
        const moved = arr.splice(d.index, 1)[0]
        arr.splice(target, 0, moved)
        const saved = wx.getStorageSync('product_sub_order') || {}
        saved[d.scope] = arr.map(x => x.title)
        try { wx.setStorageSync('product_sub_order', saved) } catch (e) {}
      }
    }
    this.setData({ dragging: false, dragKind: '', dragIndex: -1, dragDelta: 0, dragTarget: -1 }, () => this.load())
    setTimeout(() => { this._suppressTap = false }, 300)
  },

  toggleGroup(e) {
    if (this._suppressTap) return
    const key = e.currentTarget.dataset.key
    const open = Object.assign({}, this.data.openGroups)
    // 客户层也是手风琴：开一个客户，其它客户全部收起；关的时候只关自己
    const openGroups = open[key] ? (delete open[key], open) : { [key]: true }
    // 切换客户时把上一组的系列一起收起，避免下次打开直接弹出一堆产品
    this.setData({ openGroups, seriesOpen: {} }, () => this.load())
  },

  toggleSubGroup(e) {
    const key = e.currentTarget.dataset.key
    const open = Object.assign({}, this.data.subOpen)
    this.setData({ subOpen: open[key] ? (delete open[key], open) : { [key]: true } }, () => this.load())
  },

  toggleSeriesGroup(e) {
    const key = e.currentTarget.dataset.key
    const open = Object.assign({}, this.data.seriesOpen)
    // 手风琴：开一个系列，其它系列全部收起；关的时候只关自己
    const seriesOpen = open[key] ? (delete open[key], open) : { [key]: true }
    this.setData({ seriesOpen }, () => this.load())
  },

  expandAll() {
    // 全部展开：客户和系列都打开
    const openGroups = {}
    const seriesOpen = {}
    ;(this.data.sections || []).forEach(s => {
      openGroups[s.key] = true
      ;(s.series || []).forEach(ser => { if (ser.title) seriesOpen[ser.key] = true })
    })
    this.setData({ openGroups, seriesOpen }, () => this.load())
  },

  collapseAll() {
    this.setData({ openGroups: {}, seriesOpen: {}, subOpen: {} }, () => this.load())
  },

  goNew() {
    wx.navigateTo({ url: '/pages/product-edit/product-edit' })
  },

  goEdit(e) {
    wx.navigateTo({ url: '/pages/product-edit/product-edit?id=' + e.currentTarget.dataset.id })
  },

  goImport() {
    wx.navigateTo({ url: '/pages/product-import/product-import' })
  },

  undoLast() {
    const item = app.undoLast()
    if (!item) { this.setData({ undoLabel: '' }); return }
    wx.showToast({ title: '已撤销', icon: 'success' })
    this.setData({ undoLabel: app.undoLabel() })
    this.load()
  }
})
