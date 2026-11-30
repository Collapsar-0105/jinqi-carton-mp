const app = getApp()
const C = require('../../utils/constants.js')

Page({
  data: {
    fontClass: '',
    keyword: '',
    list: [],
    groups: [],
    seriesOpen: {},
    subOpen: {},
    customer: ''
  },

  onShow() {
    this.setData({ fontClass: app.getFontClass() })
    const customer = wx.getStorageSync('pending_customer_filter') || ''
    wx.removeStorageSync('pending_customer_filter')
    if (customer) {
      wx.setNavigationBarTitle({ title: customer + ' 的产品' })
    }
    this.setData({ customer })
    this.load()
  },

  load() {
    const kw = this.data.keyword
    const customer = this.data.customer
    const list = app.getProducts()
      .filter(p => !customer || (p.customers || []).indexOf(customer) > -1)
      .filter(p => app.matchKeywords(app.productSearchText(p), kw))
      .map(p => {
        const size = p.sizeL ? p.sizeL + '×' + p.sizeW + '×' + p.sizeH + 'mm' : ''
        return Object.assign({}, p, {
          summary: [p.craft || '草箱', p.boxType, p.flute, size].filter(Boolean).join(' · ')
        })
      })
      // 默认按「客户-系列」排序：同客户下按系列聚在一起
      .sort((a, b) => app.compareProductCustomerSeries(a, b))

    // 许昌恒尔：系列按 '-' 再拆一层（-前=系列，-后=次级分类）
    const splitSub = customer === '许昌恒尔'
    const subOpen = this.data.subOpen || {}
    const keyOf = p => {
      const str = String(p.series || '')
      if (!splitSub) return str
      const i = str.indexOf('-')
      return i > 0 ? str.slice(0, i) : str
    }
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
    const open = this.data.seriesOpen || {}
    const map = {}
    const order = []
    list.forEach(p => {
      const sr = keyOf(p)
      if (!(sr in map)) { map[sr] = []; order.push(sr) }
      map[sr].push(p)
    })
    order.sort((a, b) => {
      if (!a !== !b) return a ? -1 : 1
      return String(a).localeCompare(String(b), 'zh-Hans-CN')
    })
    // 搜索时直接展开，避免搜到了却看不见
    const groups = order.map(sr => {
      const key = 's:' + sr
      const items = map[sr]
      if (!splitSub) {
        return { title: sr || '【散单】', key, items, count: items.length, collapsed: kw ? false : !open[key] }
      }
      const smap = {}
      const sorder = []
      items.forEach(p => {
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
        return { title: sub || '【未分类】', key: skey, items: smap[sub], count: smap[sub].length, collapsed: kw ? false : !subOpen[skey] }
      })
      subs = sortBySaved(subs, subOrderMap[customer + '|' + (sr || '')], x => x.title)
      if (sorder.length === 1 && !sorder[0]) {
        return { title: sr || '【散单】', key, items, count: items.length, collapsed: kw ? false : !open[key] }
      }
      return { title: sr || '【散单】', key, items, count: items.length, collapsed: kw ? false : !open[key], subs }
    })

    // 系列顺序跟随产品档案里长按拖拽保存的顺序
    const ordered = sortBySaved(groups, seriesOrderMap[customer || ''], x => x.title)
    this.setData({ list, groups: ordered })
  },

  toggleSubGroup(e) {
    const key = e.currentTarget.dataset.key
    const open = Object.assign({}, this.data.subOpen)
    this.setData({ subOpen: open[key] ? (delete open[key], open) : { [key]: true } }, () => this.load())
  },

  toggleSeriesGroup(e) {
    const key = e.currentTarget.dataset.key
    const seriesOpen = Object.assign({}, this.data.seriesOpen)
    seriesOpen[key] = !seriesOpen[key]
    this.setData({ seriesOpen }, () => this.load())
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.load())
  },

  choose(e) {
    const id = e.currentTarget.dataset.id
    wx.setStorageSync('pending_product_id', id)
    wx.navigateBack()
  },

  goArchive() {
    wx.switchTab({ url: '/pages/product/product' })
  }
})
