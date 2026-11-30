const cloudApi = require('./utils/cloud.js')
const cloudOrders = require('./utils/cloudOrders.js')
const cloudColl = require('./utils/cloudColl.js')
const C = require('./utils/constants.js')

const SYNC_KEYS = [
  'factory_data', 'product_archive', 'customer_list', 'supplier_list',
  'stock_alerts', 'work_years', 'factory_list',
  'ui_orders'   // 手动排序规则（客户/系列/二级），跟数据一起上云
]

// ===== 演示/测试数据名单（2026-11-13）=====
// 第一批种子数据的名称和 ID 里没有「测试」二字，前缀规则识别不了，只能列名单。
// 只删这些明确是演示用的记录；真实客户/产品不在此列。
const SEED_PRODUCT_IDS = [
  'CB500D', 'CB320H', 'CB600S', 'CX4C', 'CX2C', 'TX200', 'CB800S', 'CX6L', 'HRS8812'
]
const SEED_CUSTOMER_NAMES = [
  '宏远纸品（广州仓）', '恒信食品', '联泰电器', '昌隆五金', '泰丰日化', '美的'
]

App({
  globalData: {
    // mode: 'local' 本地 / 'checking' 正在查授权 / 'pending' 未授权（等管理员）/ 'cloud' 已授权
    // checking 是关键：进入小程序时云端校验还没回来，这时不能弹「等待授权」，
    // 等 pull 回来再说 —— 已授权的直接进，没授权的才提示
    cloud: { ready: false, allowed: false, openid: '', lastSync: 0, error: '', mode: 'local', checking: false }
  },

  onShow() {
    this.triggerPrivacyAuth()
    this.ensureIdentity()
    // 版本更新检查：必须放在最前面，不能被下面的节流 return 拦掉
    this.checkUpdate()
    // 版本闸门：低于云端最低版本直接拦下
    this.checkVersionGate()
    const now = Date.now()
    // 10 秒节流：切回前台时能较快拿到最新的授权状态
    // （管理员在后台授权后，用户切回来不用等太久才看到订单）
    if (now - (this._lastPullAt || 0) < 10000) return
    this._lastPullAt = now
    this.cloudPull(true)
  },

  // ===== 小程序版本更新 =====
  // 微信的 getUpdateManager 返回的是单例，onUpdateReady 等是「加监听器」语义，
  // 重复调用会重复注册 → 弹窗弹好几次。所以只注册一次，之后直接复用。
  // 微信客户端的更新检查本身由系统触发（onShow 时系统会自己查），我们只负责听结果。
  //
  // 本地怎么测（开发者工具）：
  //   1) 点工具栏「编译」旁的小箭头 → 「添加编译模式」
  //   2) 在「自定义编译条件」弹窗里勾选「下次编译时模拟更新」，
  //      状态选「成功」或「失败」
  //   3) 确定后重新编译 —— 模拟器会走一遍更新流程，
  //      onUpdateReady / onUpdateFailed 会被触发，弹窗和重启逻辑都能看到
  //   注意：这个模拟只生效一次，再测要重新勾选。
  //   （模拟更新是开发者工具的「模拟器运行时状态」，不在项目配置文件里，
  //     所以改 project.private.config.json 的 condition 是没用的）
  checkUpdate() {
    if (!wx.getUpdateManager) return
    if (this._updateMgr) return          // 已注册过，不重复注册
    try {
      const mgr = wx.getUpdateManager()
      if (!mgr) return
      this._updateMgr = mgr

      mgr.onUpdateReady(() => {
        // 新版本已下载好，询问用户是否立即重启应用
        wx.showModal({
          title: '有新版本',
          content: '新版本已经下载完成，是否立即重启应用？',
          confirmText: '立即更新',
          cancelText: '稍后再说',
          success: res => {
            if (res.confirm) {
              // applyUpdate 会重启小程序并加载新版本
              mgr.applyUpdate()
            }
          }
        })
      })

      mgr.onUpdateFailed(() => {
        // 更新包下载失败：只能让用户手动删除小程序重新进入
        wx.showModal({
          title: '更新失败',
          content: '新版本下载失败，请删除小程序后重新打开以获取最新版本。',
          showCancel: false,
          confirmText: '知道了'
        })
      })

      mgr.onCheckForUpdate(() => {
        // 有新版本时微信会接着回调 onUpdateReady；没有新版本这里什么都不用做
      })
    } catch (e) {
      // 老基础库没有这个接口，忽略即可
      this._updateMgr = null
    }
  },

  // ===== 版本闸门 =====
  // 最低版本由云端下发（config/version → { min }），低于它禁止继续使用。
  // 为什么不下发到本地常量：旧客户端读的是自己那份常量，永远是旧的，拦不住自己。
  checkVersionGate() {
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    if (this._verChecking) return
    this._verChecking = true
    this.cloudCall('version').then(res => {
      this._verChecking = false
      if (!res || !res.ok || !res.minVersion) return
      if (C.compareVersion(C.APP_VERSION, res.minVersion) >= 0) return
      this.blockOldVersion(res.minVersion, res.latestVersion)
    }).catch(() => { this._verChecking = false })
  },

  blockOldVersion(minVersion, latestVersion) {
    if (this._verBlocking) return
    this._verBlocking = true
    const latest = latestVersion || minVersion
    wx.showModal({
      title: '需要更新',
      content: '当前版本 ' + C.APP_VERSION + ' 已停用，最新版本 ' + latest + '。\n\n必须更新后才能使用。点「清除数据并更新」会清掉本机缓存，下次打开从云端重新同步。',
      showCancel: false,
      confirmText: '清除数据并更新',
      success: res => {
        if (!res.confirm) { this._verBlocking = false; return }
        this.clearLocalAndUpdate(latest)
      },
      fail: () => { this._verBlocking = false }
    })
  },

  // 清本机缓存 → 尝试应用已下载的新版本 → 退出，用户重开即加载新版
  clearLocalAndUpdate(latest) {
    wx.showLoading({ title: '正在清理…', mask: true })
    try { wx.clearStorageSync() } catch (e) {}
    this._kv = {}
    try { this.clearCache() } catch (e) {}
    let mgr = this._updateMgr
    if (!mgr && wx.getUpdateManager) { try { mgr = wx.getUpdateManager() } catch (e) {} }
    setTimeout(() => {
      wx.hideLoading()
      // 新版本已下载时，applyUpdate 会直接重启到新版
      if (mgr && mgr.applyUpdate) {
        try { mgr.applyUpdate() } catch (e) {}
      }
      wx.showModal({
        title: '本机数据已清除',
        content: '请点「退出」后重新打开小程序。\n\n如果打开后仍提示版本过低，说明微信还没拿到 ' + latest + '：在微信「发现-小程序」里长按删除，再搜索进入即可。',
        showCancel: false,
        confirmText: '退出',
        success: () => { if (wx.exitMiniProgram) { try { wx.exitMiniProgram() } catch (e) {} } }
      })
    }, 400)
  },

  // 触发微信官方的隐私授权弹窗（底部半屏那张：小程序名 + 申请什么 + 用途 + 拒绝/允许）
  // 原理：用户还没同意隐私协议时，调用任何隐私接口，微信都会自动弹出官方授权弹窗。
  // 前提是后台《用户隐私保护指引》里已经声明了对应的信息类型，否则接口是被直接禁用的。
  triggerPrivacyAuth() {
    if (!wx.getPrivacySetting) return
    wx.getPrivacySetting({
      success: res => {
        if (!res || !res.needAuthorization) return
        // 调一个隐私接口把官方弹窗引出来（返回值我们不用，只要那个同意动作）
        if (wx.requirePrivacyAuthorize) {
          wx.requirePrivacyAuthorize({
            success: () => {},
            fail: () => {}
          })
        }
        if (wx.getUserProfile) {
          wx.getUserProfile({
            desc: '用于在用户管理里标识这台设备',
            lang: 'zh_CN',
            success: () => {},
            fail: () => {}
          })
        }
      },
      fail: () => {}
    })
  },

  // 扫码进入先让使用者取一下微信昵称（官方昵称输入框，聚焦即弹微信昵称小卡片）。
  // 只是官方组件，不自造弹窗；取完（或跳过）就进系统。
  ensureIdentity() {
    if (this.hasNickname()) return
    // 点过「暂不填写」就不再拦
    let skipped = 0
    try { skipped = wx.getStorageSync('identity_skipped') || 0 } catch (e) {}
    if (skipped) return
    if (this._identityShown) return
    this._identityShown = true
    const pages = getCurrentPages()
    const cur = pages.length ? pages[pages.length - 1].route : ''
    if (cur === 'pages/identity/identity') return
    setTimeout(() => {
      wx.reLaunch({ url: '/pages/identity/identity' })
    }, 300)
  },

  onLaunch() {
    // 每一步单独兜底：任何一步出错都不能拖累云端初始化，否则整台设备会像"崩了"
    this._launchErrors = []
    const step = (name, fn) => {
      try { fn.call(this) } catch (e) {
        const msg = name + '：' + ((e && e.message) || e)
        this._launchErrors.push(msg)
        try { console.error('[启动异常]', msg) } catch (e2) {}
      }
    }
    step('隐私授权', this.triggerPrivacyAuth)
    step('身份确认', this.ensureIdentity)
    step('自动备份', this.autoBackup)
    step('数据迁移', this.migrate)
    step('清理金额与旧模块', this.purgeMoneyAndModules)
    step('迁移排序规则', this.migrateUiOrders)
    step('云初始化', this.initCloud)
    step('网络监听', this.watchNetwork)
    this.globalData.launchErrors = this._launchErrors
  },

  // 页面通过 app.cloudOrders() 直接拿到订单云读写模块（年结存、详情拉单、订单分页都靠它）
  cloudOrders() {
    return cloudOrders
  },

  collectPayload() {
    const out = {}
    SYNC_KEYS.forEach(k => {
      try { out[k] = wx.getStorageSync(k) || '' } catch (e) { out[k] = '' }
    })
    // 测试数据永不上云：即使本机还留着，也不会再被推回去
    const filt = (raw, keep) => {
      try {
        const list = JSON.parse(raw || '[]')
        if (!Array.isArray(list)) return raw
        const next = list.filter(keep)
        return next.length === list.length ? raw : JSON.stringify(next)
      } catch (e) { return raw }
    }
    if (out.customer_list) out.customer_list = filt(out.customer_list, c => !this._isTestCustomer(c && c.name))
    if (out.supplier_list) out.supplier_list = filt(out.supplier_list, s => !this._isTestName(s && s.name))
    if (out.product_archive) out.product_archive = filt(out.product_archive, p => !this._isTestProduct(p))
    if (out.stock_alerts) out.stock_alerts = filt(out.stock_alerts, a => !this._isTestProductId(a && a.productId))
    // 订单已经一单一个云端文档，整包里不必再塞一份（否则每次上传都是几十上百 KB）
    try {
      const d = this._safeParse(out.factory_data, null)
      if (d && d.orders) {
        const slim = Object.assign({}, d)
        delete slim.orders
        out.factory_data = JSON.stringify(slim)
      }
    } catch (e) {}
    // 告诉云端「我是基于哪个版本改的」，云端发现别人改过就回 CONFLICT
    out._baseAt = this._cloudBaseAt || 0
    return out
  },

  // ===== 合并工具（多端同时改不要互相覆盖）=====
  _safeParse(raw, fallback) {
    if (!raw) return fallback
    if (typeof raw === 'object') return raw
    try { return JSON.parse(raw) } catch (e) { return fallback }
  },

  _numOrZero(v) { return Number(v) || 0 },

  // 按 key 合并两个数组：同 key 取 updatedAt 新的；本地独有的保留
  mergeList(localList, remoteList, keyFn, timeFn) {
    const map = {}
    const order = []
    ;C.arr(localList).forEach(x => {
      const k = keyFn(x)
      if (!k) return
      if (!map[k]) order.push(k)
      map[k] = x
    })
    ;C.arr(remoteList).forEach(r => {
      const k = keyFn(r)
      if (!k) return
      const l = map[k]
      if (!l) { map[k] = r; order.push(k); return }
      const lt = timeFn ? timeFn(l) : 0
      const rt = timeFn ? timeFn(r) : 0
      // 云端更新（或本地没有时间戳）才覆盖
      if (rt > lt) map[k] = Object.assign({}, l, r)
    })
    return order.map(k => map[k])
  },

  // 合并整包 factory_data：订单按 id+updatedAt，其余字段本地有就用本地
  mergeFactoryJSON(localRaw, remoteRaw) {
    const local = this._safeParse(localRaw, null)
    const remote = this._safeParse(remoteRaw, null)
    if (!remote) return localRaw
    if (!local) return JSON.stringify(remote)
    const orders = this.mergeList(local.orders || [], remote.orders || [],
      o => o && o.id, o => this._numOrZero(o && o.updatedAt))
    return JSON.stringify(Object.assign({}, remote, local, {
      orders,
      seq: Math.max(this._numOrZero(local.seq), this._numOrZero(remote.seq)) || 1
    }))
  },

  // 合并集合型数据（产品按 id、客户供应商按名字）
  mergeCollJSON(localRaw, remoteRaw, key) {
    const local = this._safeParse(localRaw, [])
    const remote = this._safeParse(remoteRaw, [])
    if (!Array.isArray(remote)) return localRaw
    if (!Array.isArray(local) || !local.length) return JSON.stringify(remote)
    const merged = this.mergeList(local, remote,
      x => x && (key === 'name' ? x.name : x.id),
      x => this._numOrZero(x && x.updatedAt))
    return JSON.stringify(merged)
  },

  // 工作年设置是对象 { "2026": {start, end} }：按年份合并，云端优先，本地独有的年份保留
  mergeWorkYearsJSON(localRaw, remoteRaw) {
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v)
    const local = this._safeParse(localRaw, {})
    const remote = this._safeParse(remoteRaw, {})
    if (!isObj(remote)) return localRaw
    if (!isObj(local)) return JSON.stringify(remote)
    return JSON.stringify(Object.assign({}, local, remote))
  },

  // 整包以云端为准；订单是一单一个云端文档，由 syncOrdersFromCloud 单独同步，
  // 整包里没有 orders，所以这里保留本地订单，避免被空值清掉
  applyFactoryCloudFirst(localRaw, remoteRaw) {
    let remote = {}
    let local = {}
    try { remote = JSON.parse(remoteRaw || '{}') || {} } catch (e) { remote = {} }
    try { local = JSON.parse(localRaw || '{}') || {} } catch (e) { local = {} }
    const next = Object.assign({}, remote)
    next.orders = local.orders || []
    return JSON.stringify(next)
  },

  applyCloudPayload(payload) {
    if (!payload) return false
    this._applying = true
    SYNC_KEYS.forEach(k => {
      if (payload[k] === undefined) return
      try {
        const localRaw = wx.getStorageSync(k)
        let next = payload[k]
        if (k === 'factory_data') {
          next = this.applyFactoryCloudFirst(localRaw, payload[k])
        } else if (k === 'product_archive' || k === 'customer_list' || k === 'supplier_list') {
          // 云端为准：直接覆盖，不再保留本机独有、也不再按更新时间合并
          next = payload[k] || localRaw
        } else if (k === 'work_years') {
          // 工作年按年份合并：云端优先（后改的覆盖），本地独有的年份保留
          next = this.mergeWorkYearsJSON(localRaw, payload[k])
        } else if (k === 'ui_orders') {
          // 排序规则以云端为准：云端有就用云端的，本机只是缓存
          next = payload[k] || localRaw
        } else if (localRaw) {
          // 常备预警：本地有就保留本地，别被云端空值冲掉
          next = localRaw
        }
        wx.setStorageSync(k, next)
      } catch (e) {}
    })
    const at = Number(payload._updatedAt) || Date.now()
    wx.setStorageSync('sync_updated_at', at)
    this._cloudBaseAt = at
    this.clearCache()
    this._applying = false
    return true
  },

  // ===== 云端优先：没有连上云端就不允许读改 =====
  isOnline() {
    const c = this.globalData.cloud
    return !!(c && c.ready && c.online !== false)
  },

  requireOnline() {
    if (this.isOnline()) return true
    // 首次云端检查还没返回（启动清理/迁移阶段）不拦，避免内部维护写不进去
    if (!this.globalData.cloud.checked) return true
    try { wx.showToast({ title: '未连接云端，无法保存', icon: 'none' }) } catch (e) {}
    return false
  },

  // 页面进入时调用：离线就弹窗挡住，联网后重试
  ensureOnline() {
    if (this.isOnline()) return true
    wx.showModal({
      title: '无法连接云端',
      content: '数据都在云端，联网后才能使用。请检查网络后重试。',
      showCancel: false,
      confirmText: '重试',
      success: () => {
        this.cloudPull(true).then(() => {
          if (this.isOnline()) { try { wx.showToast({ title: '已连接', icon: 'success' }) } catch (e) {} }
        })
      }
    })
    return false
  },

  setCloud(patch) {
    this.globalData.cloud = Object.assign({}, this.globalData.cloud, patch)
  },

  // 授权状态变了：通知当前页面刷新提示（已授权的自动把订单拉出来，不用用户点按钮）
  notifyAuthChanged() {
    try {
      const pages = getCurrentPages()
      const cur = pages[pages.length - 1]
      if (cur && typeof cur.onAuthStateChanged === 'function') cur.onAuthStateChanged()
    } catch (e) {}
  },

  watchNetwork() {
    if (!wx.onNetworkStatusChange) return
    wx.onNetworkStatusChange(res => {
      if (!res.isConnected) { this.setCloud({ online: false }); return }
      this.cloudPull(true).then(() => this.setCloud({ online: true })).catch(() => {})
      this.cloudPush(true)
    })
  },

  initCloud() {
    const env = wx.getStorageSync('cloud_env') || 'cloud1-d5gv2u5lo1ad3e74a'
    if (!env) {
      this.setCloud({ error: '未配置云环境（在备份页填写环境 ID）', mode: 'local' })
      return
    }
    if (!wx.cloud) {
      this.setCloud({ error: '当前基础库不支持云开发', mode: 'local' })
      return
    }
    try {
      wx.cloud.init({ env, traceUser: true })
    } catch (e) {
      this.setCloud({ error: '云初始化失败', mode: 'local' })
      return
    }
    this.cloudPull(true)
  },

  cloudCall(action, payload) {
    return cloudApi.call(action, payload)
  },

  cloudPull(silent, force) {
    // 标记「正在查授权」：页面据此判断该不该弹「等待授权」提示
    this.setCloud({ checking: true })
    return cloudApi.call('pull').then(res => {
      if (!res || !res.ok) {
        if (res && res.error === 'NOT_ALLOWED') {
          this.setCloud({ mode: 'pending', allowed: false, checking: false, checked: true, openid: res.openid || '', error: '等待管理员授权' })
          // 还没被授权也要先把名字报上去，管理员才知道该授权谁
          this.promptUserName()
        } else {
          this.setCloud({ error: (res && res.error) || '未授权', mode: 'local', checking: false, online: false, checked: true })
          this.showOfflineOnce()
        }
        this.notifyAuthChanged()
        return null
      }
      this.setCloud({ ready: true, online: true, checked: true, allowed: true, checking: false, admin: !!res.admin, role: res.role || (res.admin ? 'admin' : 'worker'), openid: res.openid || '', error: '', mode: 'cloud' })
      // 云端就绪后立刻做版本闸门检查（首屏 onShow 时云端可能还没连上）
      this.checkVersionGate()
      this.flushSampleRemovals()
      this.mirrorSyncOnce()
      this._cloudBaseAt = Number(res.updatedAt) || 0
      this.flushPendingPush()
      // 地址清理由本机发起：先把清过的数据推上云，再拉订单，避免旧地址又被拉回来
      this.flushAddressPurge()
      // 测试数据（【测试】/测试客户·/TEST-* 等前缀）清干净并推上云
      this.flushTestPurge()
      // 手填纸板箱型（梯形/连体/异型）历史上被强制两片成型，先纠正再拉单
      this.migrateManualBoardTwoPiece()
      // 云端为准：订单集合全量覆盖本地
      this.syncOrdersFromCloud().then(() => {
        // 拉回来的单可能还带旧地址字段（云覆盖本地是合并语义），再清一次并补推
        try { this.migrateRemoveAddresses(); this.flushAddressPurge(); this.purgeTestData(); this.flushTestPurge() } catch (e) {}
        try { this.reloadCurrentPage() } catch (e) {}
      })
      try { wx.setStorageSync('role', res.role || (res.admin ? 'admin' : 'worker')) } catch (e) {}
      this.promptUserName()
      this.backfillOrders()
      const localAt = Number(wx.getStorageSync('sync_updated_at')) || 0
      const remoteAt = Number(res.updatedAt) || 0
      let localCount = 0
      try { localCount = (this.getData().orders || []).length } catch (e) {}
      const remoteByOther = !!(res.updatedBy && res.updatedBy !== (this.globalData.cloud.openid || ''))
      const remoteHasOrders = !!(res.payload && res.payload.factory_data &&
        (JSON.parse(res.payload.factory_data || '{}').orders || []).length > 0)
      const localEmpty = localCount === 0 && remoteHasOrders

      if (!res.payload) {
        // 云端为空：把本机数据推上去
        this.notifyAuthChanged()
        return this.cloudPush(true)
      }
      if (force || remoteAt > localAt || localEmpty || remoteByOther) {
        const payload = Object.assign({}, res.payload, { _updatedAt: remoteAt })
        this.applyCloudPayload(payload)
        // 拉下来的旧数据里可能还带测试数据，合并后再清一次并补推
        this.purgeTestData()
        this.flushTestPurge()
        // 云端订单可能还带价格字段/打样单，落地后再清一次（幂等）
        this.purgeMoneyAndModules()
    this.refreshCollFromCloud()
        this.setCloud({ lastSync: remoteAt })
        this.reloadCurrentPage()
        this.notifyAuthChanged()
        return res
      }
      if (localAt > remoteAt) {
        this.notifyAuthChanged()
        return this.cloudPush(true)
      }
      this.setCloud({ lastSync: remoteAt })
      this.notifyAuthChanged()
      return res
    }).catch(err => {
      this.setCloud({ error: (err && err.errMsg) || '云函数未部署', mode: 'local', checking: false })
      this.notifyAuthChanged()
      return null
    })
  },

  cloudPush(force) {
    const c = this.globalData.cloud
    if (!c.ready) {
      if (force) return Promise.resolve(null)
      return Promise.resolve(null)
    }
    if (this._pushTimer) clearTimeout(this._pushTimer)
    const run = () => {
      const payload = this.collectPayload()
      const send = () => cloudApi.call('push', this.collectPayload()).then(res => {
        // 别人先改过：先合并云端，再把这个合并结果推上去
        if (res && res.error === 'CONFLICT' && res.payload) {
          // 云端为准：直接采用云端版本，本机这次改动作废（别再覆盖回去）
          this.applyCloudPayload(Object.assign({}, res.payload, { _updatedAt: res.updatedAt }))
          this.setCloud({ lastSync: res.updatedAt, error: '' })
          try { wx.showToast({ title: '数据已被其他人更新，已同步为最新', icon: 'none' }) } catch (e) {}
          return { ok: true, conflict: true }
        }
        if (res && res.ok) {
          this._cloudBaseAt = res.updatedAt
          wx.setStorageSync('sync_updated_at', res.updatedAt)
          this.setCloud({ lastSync: res.updatedAt, error: '' })
        }
        return res
      }).catch(() => null)
      return send()
    }
    if (force) return run()
    return new Promise(resolve => {
      this._pushTimer = setTimeout(() => { this._pushTimer = null; run().then(resolve) }, 800)
    })
  },

  // 云数据落地后刷新当前页：优先让页面自己重载数据，避免整页 reLaunch 的闪白和重建
  reloadCurrentPage() {
    try {
      const pages = getCurrentPages()
      const cur = pages[pages.length - 1]
      if (!cur) return
      // 页面声明了 noAutoReload（如「新建订单」有未保存的表单），云同步不要重建它，
      // 否则正在填的内容会被 reLaunch 清空（1.9.50）
      if (cur.noAutoReload) return
      if (typeof cur.loadOrder === 'function') return cur.loadOrder()
      if (typeof cur.load === 'function') return cur.load()
      if (typeof cur.loadLocal === 'function') return cur.loadLocal()
      // 这里绝对不能用 reLaunch 兜底：
      // reLaunch 会清空整个页面栈，用户按返回就直接退出小程序，
      // 正在填的表单也会被清掉。页面靠自己的 onShow 刷新即可。
    } catch (e) {}
  },

  // 自动备份列表（每天首次启动存一份，最多 3 份）
  getAutoBackups() {
    const out = []
    ;['auto_backup_1', 'auto_backup_2', 'auto_backup_3'].forEach(key => {
      let snap = null
      try {
        const raw = wx.getStorageSync(key)
        snap = raw ? JSON.parse(raw) : null
      } catch (e) { snap = null }
      if (!snap) return
      let products = 0
      let customers = 0
      try { products = C.arr(JSON.parse(snap.product_archive || '[]')).length } catch (e) {}
      try { customers = C.arr(JSON.parse(snap.customer_list || '[]')).length } catch (e) {}
      out.push({ key, date: snap.date || '未知日期', products, customers })
    })
    return out
  },

  // 用自动备份恢复「产品档案 + 客户名单」（导入回滚用；订单不动）
  restoreAutoBackup(key) {
    let snap = null
    try {
      const raw = wx.getStorageSync(key)
      snap = raw ? JSON.parse(raw) : null
    } catch (e) { return false }
    if (!snap) return false
    // 恢复前先记撤销点：恢复本身也能再撤回去
    this.recordUndo('customers', this.getCustomers(), '恢复备份（客户）')
    this.recordUndo('products', this.getProducts(), '恢复备份（产品）')
    let list = []
    let cust = []
    try { list = JSON.parse(snap.product_archive || '[]') } catch (e) { list = [] }
    try { cust = JSON.parse(snap.customer_list || '[]') } catch (e) { cust = [] }
    this.saveProducts(C.arr(list))
    this.saveCustomers(C.arr(cust))
    return true
  },

  // 一次性清理（2026-11-23）：价格/金额字段全部删除，打样单与采购物料模块下线
  // 只跑一次（purge_money_v1），跑完把本机结果推回云端
  // 幂等：本地已清就什么也不做；云同步把字段带回来时会再清一次
  purgeMoneyAndModules() {
    const data = this.getData()
    const orders = C.arr(data.orders)
    const keep = []
    const sampleIds = []
    let changed = false
    orders.forEach(o => {
      if (!o) return
      if (o.isSample) { sampleIds.push(o.id); changed = true; return }
      ;['price', 'amount', 'total', 'totalAmount'].forEach(k => {
        if (o[k] !== undefined) { delete o[k]; changed = true }
      })
      C.arr(o.items).forEach(it => {
        if (!it) return
        ;['price', 'factoryPrice', 'amount'].forEach(k => {
          if (it[k] !== undefined) { delete it[k]; changed = true }
        })
      })
      C.arr(o.shipments).forEach(sh => {
        if (sh && sh.amount !== undefined) { delete sh.amount; changed = true }
      })
      keep.push(o)
    })
    if (changed) {
      data.orders = keep
      this.saveData(data)
      keep.forEach(o => { try { this.pushOrderCloud(o.id) } catch (e) {} })
      // 打样订单：云端文档可能还没删掉，先记下来，云就绪/同步后再删
      if (sampleIds.length) {
        let pend = []
        try { pend = this._kvRead('pending_sample_removals', []) || [] } catch (e) { pend = [] }
        sampleIds.forEach(id => { if (pend.indexOf(id) < 0) pend.push(id) })
        this._kvWrite('pending_sample_removals', pend)
      }
      sampleIds.forEach(id => { try { this.removeOrderCloud(id) } catch (e) {} })
      this._subsCache = null
    }
    // 产品参考单价
    const products = this.getProducts()
    let pChanged = false
    products.forEach(p => { if (p && p.price !== undefined) { delete p.price; pChanged = true } })
    if (pChanged) this.saveProducts(products)
    // 打样草稿 / 采购物料：本机清掉（云端两个集合本来就是空的）
    try { wx.removeStorageSync('sample_drafts') } catch (e) {}
    try { wx.removeStorageSync('purchases') } catch (e) {}
    this.flushSampleRemovals()
  },

  // 把待删的打样订单从云端真正删掉（云没就绪就留着，下次再删）
  flushSampleRemovals() {
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    let ids = []
    try { ids = this._kvRead('pending_sample_removals', []) || [] } catch (e) { ids = [] }
    if (!ids.length) return
    const rest = []
    ids.forEach(id => {
      try {
        const r = cloudOrders.remove(id)
        if (r && r.then) r.catch(() => rest.push(id))
      } catch (e) { rest.push(id) }
    })
    this._kvWrite('pending_sample_removals', rest)
  },

  // 每天首次启动自动快照，保留 3 份
  autoBackup() {
    try {
      const today = this.now()
      if (wx.getStorageSync('auto_backup_date') === today) return
      const snapshot = {
        date: today,
        factory_data: wx.getStorageSync('factory_data') || '',
        product_archive: wx.getStorageSync('product_archive') || '',
        customer_list: wx.getStorageSync('customer_list') || '',
        supplier_list: wx.getStorageSync('supplier_list') || '',
      }
      for (let i = 3; i > 1; i--) {
        const prev = wx.getStorageSync('auto_backup_' + (i - 1))
        if (prev) wx.setStorageSync('auto_backup_' + i, prev)
      }
      wx.setStorageSync('auto_backup_1', JSON.stringify(snapshot))
      wx.setStorageSync('auto_backup_date', today)
    } catch (e) {}
  },

  // 云端订单集合缺单时，把本地订单整体补推一次（只在云上更少时触发，每次启动最多一次）
  // 云端为准：本机不再往云端回填订单，避免旧设备把历史单重新灌回去
  backfillOrders() {
    return
  },

  // 老数据兼容
  migrate() {
    try {
      const raw = wx.getStorageSync('customer_list')
      if (raw) {
        const list = JSON.parse(raw)
        if (Array.isArray(list) && list.some(c => typeof c === 'string')) {
          this.saveCustomers(list.map(c => (typeof c === 'string'
            ? { name: c, contact: '', phone: '' }
            : c)))
        }
      }

      const factories = this.getFactories()
      if (factories.length) {
        const suppliers = this.getSuppliers()
        factories.forEach(name => {
          if (!suppliers.find(s => s.name === name)) {
            suppliers.push({ name, types: ['成品箱'], note: '由代工厂迁移', contact: '', phone: '' })
          }
        })
        this.saveSuppliers(suppliers)
        this.saveFactories([])
      }

      this.migrateOrders()
      this.migrateStepQty()
      this.migrateProducts()
      this.migrateOrderSteps()
      this.migrateTrapezoidSize()
      this.migrateRemoveAddresses()
      this.purgeTestData()
    } catch (e) {}
  },

  // 订单升级到 v2：一单多产品、工期、暂缓、入库、分批送货
  migrateOrders() {
    const data = this.getData()
    if (data.v === 2) return
    try { wx.setStorageSync('order_migrate_backup', JSON.stringify(data)) } catch (e) {}

    data.orders = C.arr(data.orders).map(o => {
      if (o.items) return o
      const qty = Number(o.quantity) || 0
      const item = {
        productId: o.productId || '',
        productName: o.productName || o.product || '',
        craft: o.craft || '草箱',
        paperColor: o.paperColor || '',
        boxType: o.boxType || '',
        flute: o.flute || '',
        sizeL: o.sizeL || 0,
        sizeW: o.sizeW || 0,
        sizeH: o.sizeH || 0,
        tang: o.tang || 0,
        boardL: o.boardL || 0,
        boardW: o.boardW || 0,
        twoPiece: !!o.twoPiece,
        pads: o.pads || [],
        quantity: qty,
        steps: C.arr(o.steps)
          .map(s => ({
            name: s.name,
            status: s.status,
            doneQty: s.status === 'done' ? qty : 0
          }))
          .filter(s => ['压痕', '烫金', 'UV', '压纹', '送货'].indexOf(s.name) === -1),
        boards: C.arr(o.boards).map(b => ({ L: Number(b.L) || 0, W: Number(b.W) || 0, qty: Number(b.qty) || 1 })),
        factoryMode: o.factoryMode || '本厂生产',
        factoryName: o.factoryName || '',
        stocked: o.status === 'done',
        deliveredQty: o.status === 'done' ? qty : 0
      }
      return {
        id: o.id,
        customer: o.customer || '',
        orderNo: o.orderNo || '',
        status: o.status === 'done' ? 'done' : 'active',
        createdAt: o.createdAt || '',
        deliveredAt: o.deliveredAt || '',
        items: [item],
        shipments: (o.status === 'done' && qty)
          ? [{ date: o.deliveredAt || o.createdAt || '', items: [{ index: 0, qty }] }]
          : []
      }
    })
    data.v = 2
    this.saveData(data)
  },

  // 产品老数据兼容：工序规范化、纸板尺寸按公式刷新
  migrateProducts() {
    const list = this.getProducts()
    if (!list.length) return
    let changed = false
    const next = list.map(p => {
      let q = p
      const steps = C.normalizeSteps(p.steps || [])
      const hadDiff = (p.difficulty && p.difficulty.length) || (p.difficultyValues && Object.keys(p.difficultyValues).length)

      const tang = p.tang != null ? Number(p.tang) : ((p.boxType === '水箱' || p.boxType === '小盒') ? 38 : 48)
      let boardL = p.boardL || 0
      let boardW = p.boardW || 0
      let twoPiece = !!p.twoPiece
      if (!p.boardManual && p.sizeL && p.sizeW && p.sizeH) {
        const r = C.calcBoard(p.sizeL, p.sizeW, p.sizeH, tang, p.craft)
        boardL = r.length
        boardW = r.width
        twoPiece = r.twoPiece
      }

      if (JSON.stringify(steps) !== JSON.stringify(p.steps || []) || hadDiff ||
          boardL !== p.boardL || boardW !== p.boardW || twoPiece !== !!p.twoPiece) {
        changed = true
        q = Object.assign({}, p, { steps, tang, boardL, boardW, twoPiece })
        delete q.difficulty
        delete q.difficultyValues
        delete q.layers
        delete q.materialText
        delete q.paperText
        delete q.nailCount
        delete q.color
        delete q.files
      }
      return q
    })
    if (changed) this.saveProducts(next)
  },

  // 订单老数据：工序规范化（水印→生产，删掉已取消的工序）
  migrateOrderSteps() {
    const data = this.getData()
    // 用 >= 不用 ===：seed 脚本/备份里出现过 stepv=8，=== 判断会让这些数据每次启动都重跑一遍迁移
    if (Number(data.stepv) >= 7) return
    let changed = false
    ;C.arr(data.orders).forEach(o => {
      // 交期 / 工期 整块删除（1.9.10）
      if (o.deliveryDate != null || o.productionDays != null) {
        delete o.deliveryDate
        delete o.productionDays
        changed = true
      }
      ;C.arr(o.items).forEach(it => {
        const next = C.normalizeSteps(it.steps || [])
        if (JSON.stringify(next) !== JSON.stringify(it.steps || [])) {
          it.steps = next
          changed = true
        }
        if (it.factoryDeliveryDate != null) {
          delete it.factoryDeliveryDate
          changed = true
        }
        if (it.colorText != null) { delete it.colorText; changed = true }
        if (it.difficulty || it.difficultyValues || it.paperLayers || it.paperText || it.nailCount != null) {
          delete it.difficulty
          delete it.difficultyValues
          delete it.paperLayers
          delete it.paperText
          delete it.nailCount
          changed = true
        }
      })
    })
    data.stepv = 7
    if (changed) this.saveData(data)
    this.migrateOldSubs()
  },

  // 梯形箱五尺寸（上口长宽/中高/下口长宽）已废弃：梯形箱和连体箱、异型箱一样，
  // 纸箱尺寸栏不显示，纸板尺寸一律手填，历史数据里这几个字段一并清掉。
  migrateTrapezoidSize() {
    const data = this.getData()
    if (Number(data.stepv) >= 8) return
    const DEAD = ['sizeTL', 'sizeTW', 'sizeH2', 'sizeBL', 'sizeBW']
    const hasDead = o => DEAD.some(k => o[k] != null)

    // 产品档案
    const products = this.getProducts()
    let pChanged = false
    const nextProducts = products.map(p => {
      if (!hasDead(p)) return p
      const q = Object.assign({}, p)
      DEAD.forEach(k => { delete q[k] })
      pChanged = true
      return q
    })
    if (pChanged) this.saveProducts(nextProducts)

    // 订单明细
    const dirty = []
    ;C.arr(data.orders).forEach(o => {
      let hit = false
      ;C.arr(o.items).forEach(it => {
        if (!hasDead(it)) return
        DEAD.forEach(k => { delete it[k] })
        hit = true
      })
      if (hit) dirty.push(o.id)
    })

    data.stepv = 8
    this.saveData(data)
    // 订单云端是一单一文档，本地清了还要把云端那份也清掉
    dirty.forEach(id => this.pushOrderCloud(id))
  },

  // 收货地址彻底移除（1.9.101）：客户 addresses、产品 addrPreset、订单 addrList 与送货 addrIndex 全部清掉。
  // 本地立刻清；云端要等 initCloud 就绪后再推一次（flushAddressPurge），否则旧地址会留在云上。
  migrateRemoveAddresses() {
    // 客户
    let cChanged = false
    const customers = this.getCustomers().map(c => {
      if (!c || !('addresses' in c)) return c
      const o = Object.assign({}, c)
      delete o.addresses
      // 更新时间打到最新：和云端合并时本地这份才算「新」，否则旧地址会被合并回来
      o.updatedAt = Date.now()
      cChanged = true
      return o
    })
    if (cChanged) this._kvWrite('customer_list', customers)

    // 产品
    let pChanged = false
    const products = this.getProducts().map(p => {
      if (!p || !('addrPreset' in p)) return p
      const o = Object.assign({}, p)
      delete o.addrPreset
      o.updatedAt = Date.now()
      pChanged = true
      return o
    })
    if (pChanged) this._kvWrite('product_archive', products)

    // 订单：地址分配、订单级地址、送货记录里的地址序号
    const data = this.getData()
    const dirty = []
    C.arr(data.orders).forEach(o => {
      let hit = false
      C.arr(o.items).forEach(it => {
        if (!it) return
        if ('addrList' in it) { delete it.addrList; hit = true }
        if ('address' in it) { delete it.address; hit = true }
      })
      C.arr(o.shipments).forEach(s => {
        C.arr(s.items).forEach(r => {
          if (r && 'addrIndex' in r) { delete r.addrIndex; hit = true }
        })
      })
      if (hit) { o.updatedAt = Date.now(); dirty.push(o.id) }
    })
    if (dirty.length) this._kvWrite('factory_data', data)

    // 云端还没就绪，记下来等就绪后推
    if (cChanged || pChanged || dirty.length) {
      this._kvWrite('addr_purge_pending', { customers: cChanged, products: pChanged, orders: dirty })
    }
  },

  // 手填纸板的箱型（梯形箱/连体/异型箱）以前被无条件写成 twoPiece=true，纸板数量按「数量×2+5」算。
  // 成型方式应按真实进纸宽度重算（草箱 2450 / 彩箱 1600），产品和已下订单各纠正一次。
  migrateManualBoardTwoPiece() {
    const isManual = t => C.MANUAL_BOARD_TYPES.indexOf(t || '') > -1

    let pChanged = false
    const products = this.getProducts().map(p => {
      if (!p || !isManual(p.boxType)) return p
      const should = p.boxType === '连体'
        ? p.craft === '彩箱'
        : (Number(p.boardL) || 0) > C.feedLimit(p.craft)
      if (!!p.twoPiece === should) return p
      const o = Object.assign({}, p)
      o.twoPiece = should
      pChanged = true
      return o
    })
    if (pChanged) this.saveProducts(products)

    const data = this.getData()
    const dirty = []
    C.arr(data.orders).forEach(o => {
      let hit = false
      C.arr(o.items).forEach(it => {
        if (!it || !isManual(it.boxType)) return
        const should = it.boxType === '连体'
          ? it.craft === '彩箱'
          : (Number(it.boardL) || 0) > C.feedLimit(it.craft)
        if (!!it.twoPiece === should) return
        it.twoPiece = should
        hit = true
      })
      if (hit) { o.updatedAt = Date.now(); dirty.push(o.id) }
    })
    if (dirty.length) {
      this._kvWrite('factory_data', data)
      dirty.forEach(id => this.pushOrderCloud(id))
    }
  },

  // ===== 测试数据清理 =====
  // 只按固定前缀识别，避免误删真实数据：
  //   客户/供应商：【测试】、测试客户·、测试供应商·
  //   产品：id 以 TEST 开头，或名称以【测试】开头
  // 只按前缀判断（供应商用这个；客户另有名单）
  _isTestName(n) {
    return /^(【测试】|测试客户·|测试供应商·)/.test(String(n || ''))
  },
  // 客户：前缀 + 第一批演示数据名单（这批名称里没有「测试」）
  _isTestCustomer(n) {
    const name = String(n || '')
    return this._isTestName(name) || SEED_CUSTOMER_NAMES.indexOf(name) > -1
  },
  _isTestProductId(id) {
    const v = String(id || '')
    return /^TEST/i.test(v) || SEED_PRODUCT_IDS.indexOf(v) > -1
  },
  _isTestProduct(p) {
    return !!p && (this._isTestProductId(p.id) || String(p.name || '').indexOf('【测试】') === 0)
  },

  // 清掉本机遗留的测试数据（客户/供应商/产品/预警/测试订单），并记住待推云
  purgeTestData() {
    let cChanged = false
    const customers = C.arr(this.getCustomers())
    const nextCustomers = customers.filter(c => !this._isTestCustomer(c && c.name))
    if (nextCustomers.length !== customers.length) { this._kvWrite('customer_list', nextCustomers); cChanged = true }

    let sChanged = false
    const suppliers = C.arr(this.getSuppliers())
    const nextSuppliers = suppliers.filter(s => !this._isTestName(s && s.name))
    if (nextSuppliers.length !== suppliers.length) { this._kvWrite('supplier_list', nextSuppliers); sChanged = true }

    let pChanged = false
    const products = C.arr(this.getProducts())
    const nextProducts = products.filter(p => !this._isTestProduct(p))
    if (nextProducts.length !== products.length) { this._kvWrite('product_archive', nextProducts); pChanged = true }

    let aChanged = false
    const alerts = C.arr(this.getStockAlerts())
    const nextAlerts = alerts.filter(a => !this._isTestProductId(a && a.productId))
    if (nextAlerts.length !== alerts.length) { this._kvWrite('stock_alerts', nextAlerts); aChanged = true }

    const data = this.getData()
    const dirty = []
    C.arr(data.orders).forEach(o => {
      if (!o || o.status === 'deleted') return
      if (/^ORD-T/i.test(o.id || '') || this._isTestCustomer(o.customer)) {
        o.status = 'deleted'
        o.updatedAt = Date.now()
        dirty.push(o.id)
      }
    })
    if (dirty.length) this._kvWrite('factory_data', data)

    if (cChanged || sChanged || pChanged || aChanged || dirty.length) {
      this._kvWrite('test_purge_pending', {
        customers: cChanged, suppliers: sChanged, products: pChanged, alerts: aChanged, orders: dirty
      })
    }
  },

  // 云端就绪后，把清干净的名单推上去（一次性）
  flushTestPurge() {
    const p = this._kvRead('test_purge_pending', null)
    if (!p) return
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    try { wx.removeStorageSync('test_purge_pending') } catch (e) {}
    try {
      if (p.customers) this.saveCustomers(this.getCustomers())
      if (p.suppliers) this.saveSuppliers(this.getSuppliers())
      if (p.products) this.saveProducts(this.getProducts())
      if (p.alerts) this.saveStockAlerts(this.getStockAlerts())
      C.arr(p.orders).forEach(id => this.pushOrderCloud(id))
    } catch (e) {}
  },

  // 云端就绪后，把清过地址的数据推上去（一次性）
  flushAddressPurge() {    const pending = this._kvRead('addr_purge_pending', null)
    if (!pending) return
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    try { wx.removeStorageSync('addr_purge_pending') } catch (e) {}
    try {
      if (pending.customers) this.saveCustomers(this.getCustomers())
      if (pending.products) this.saveProducts(this.getProducts())
      C.arr(pending.orders).forEach(id => this.pushOrderCloud(id))
    } catch (e) {}
  },

  // 老数据的子单（旧「分批完成」留下的）：母单已经全部入库/拆完的，收回成一个母单
  migrateOldSubs() {
    if (wx.getStorageSync('subs_merged_v1')) return
    const orders = this.getAllOrders()
    const parents = orders.filter(o => !o.isSub && orders.some(s => s.isSub && s.parentId === o.id))
    parents.forEach(p => {
      const allGone = C.arr(p.items).every(it =>
        it.stocked || it.finished || Number(it.quantity) === 0)
      if (!allGone) return
      try { this.mergeSubOrders(p.id) } catch (e) {}
    })
    wx.setStorageSync('subs_merged_v1', '1')
  },
  // 历史订单：已完成的工序补记完成数量
  migrateStepQty() {
    const data = this.getData()
    let changed = false
    ;C.arr(data.orders).forEach(o => {
      C.arr(o.items).forEach(it => {
        const total = Number(it.originalQty) || Number(it.quantity) || 0
        ;C.arr(it.steps).forEach(s => {
          if (s.status === 'done' && !Number(s.doneQty) && total) {
            s.doneQty = total
            changed = true
          }
        })
      })
    })
    if (changed) this.saveData(data)
  },

  // ================= 订单 =================
  // ===== 本地存储缓存（1.9.22）=====
  // 以前 getData() 每次都 JSON.parse 整包，渲染列表时被调用几百次 → 点击明显卡顿。
  // 现在读走内存缓存，写时同步回 storage。
  _kvRead(key, fallback) {
    const c = this._kv || (this._kv = {})
    if (Object.prototype.hasOwnProperty.call(c, key)) return c[key]
    let v = fallback
    try {
      const raw = wx.getStorageSync(key)
      if (raw) v = JSON.parse(raw)
    } catch (e) {}
    c[key] = v
    return v
  },

  _kvWrite(key, value) {
    const c = this._kv || (this._kv = {})
    c[key] = value
    try { wx.setStorageSync(key, JSON.stringify(value)) } catch (e) {}
    // 订单数据变了，子单索引作废
    if (key === 'factory_data') this._subsCache = null
  },

  // 外部直接改过 storage 时调用（比如导入备份）
  clearCache() {
    this._kv = {}
    this._subsCache = null
  },

  getData() {
    const d = this._kvRead('factory_data', null)
    if (!d) return { orders: [], seq: 1, v: 2 }
    // 兜底：云端同步过程中 _kv 可能短暂处于未写完状态（缺 orders），
    // 这里保证 orders 一定是数组，避免 getAllOrders 等调用 .filter 时崩溃
    // （曾导致进入小程序即白屏/报错，见 1.9.45 修复记录）
    if (!Array.isArray(d.orders)) d.orders = []
    return d
  },

  saveData(data) {
    // 订单改动只走 pushOrderCloud（一单一个文档）；整包推送很重，改由产品/客户等操作显式触发
    this._kvWrite('factory_data', data)
  },

  // 只写本地，不触发全量云推送（订单类操作改用 pushOrderCloud 按单推）
  persistLocal(data) {
    this._kvWrite('factory_data', data)
  },

  addOrder(order) {
    if (!this.requireOnline()) return null
    const data = this.getData()
    order.id = 'ORD-' + String(data.seq || 1).padStart(3, '0')
    data.seq = (data.seq || 1) + 1
    order.createdAt = order.createdAt || this.today()
    order.status = order.status || 'active'
    order.items = order.items || []
    order.shipments = order.shipments || []
    order.updatedAt = Date.now()
    data.orders.unshift(order)
    this.saveData(data)
    this.pushOrderCloud(order.id)
    return order
  },

  // 加急状态按整棵订单树共享：母单、子单、同根的所有单
  setUrgentTree(orderId, urgent, label) {
    const data = this.getData()
    const target = data.orders.find(o => o.id === orderId)
    if (!target) return
    const rootId = target.isSub && target.parentId ? target.parentId : target.id
    const snaps = []
    data.orders.forEach(o => {
      const sameTree = o.id === rootId || (o.isSub && o.parentId === rootId)
      if (sameTree) {
        try { snaps.push({ id: o.id, order: JSON.parse(JSON.stringify(o)) }) } catch (e) {}
        o.urgent = !!urgent
        o.updatedAt = Date.now()
      }
    })
    this.recordUndo('orders', snaps, label || (urgent ? '标记加急' : '取消加急'))
    this.saveData(data)
    snaps.forEach(s => this.pushOrderCloud(s.id))
  },

  updateOrder(orderId, updater, label) {
    if (!this.requireOnline()) return null
    const data = this.getData()
    const order = data.orders.find(o => o.id === orderId)
    if (order) {
      try {
        const snap = JSON.parse(JSON.stringify(order))
        this._undo = this._undo || []
        this._undo.push({ kind: 'order', orderId, order: snap, label: label || '订单操作', at: Date.now() })
        if (this._undo.length > 30) this._undo.shift()
      } catch (e) {}
      updater(order)
      order.updatedAt = Date.now()
      this.saveData(data)
      this.pushOrderCloud(orderId)
    }
    return order
  },

  recordUndo(kind, data, label) {
    this._undo = this._undo || []
    this._undo.push({ kind, data, label, at: Date.now() })
    if (this._undo.length > 20) this._undo.shift()
  },

  setLastUndoLabel(label) {
    const u = this._undo && this._undo[this._undo.length - 1]
    if (u) u.label = label
  },

  undoLabel() {
    const u = this._undo && this._undo[this._undo.length - 1]
    return u ? (u.label || '') : ''
  },

  canUndo() {
    return !!(this._undo && this._undo.length)
  },

  saveOrderLocal(order) {
    if (!order || !order.id) return
    const data = this.getData()
    const i = data.orders.findIndex(o => o.id === order.id)
    if (i > -1) data.orders[i] = Object.assign({}, data.orders[i], order)
    else data.orders.unshift(order)
    this._kvWrite('factory_data', data)
  },

  setCollLocal(coll, items) {
    const key = { products: 'product_archive', customers: 'customer_list', suppliers: 'supplier_list' }[coll]
    if (!key) return
    this._kvWrite(key, items || [])
  },

  refreshCollFromCloud() {
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    ;['products', 'customers', 'suppliers'].forEach(coll => {
      cloudColl.list(coll).then(res => {
        if (!res || !res.ok || !res.list || !res.list.length) return
        const remote = res.list.map(x => {
          const o = Object.assign({}, x)
          delete o._id
          return o
        })
        // 合并而不是整体替换，避免把本机刚建、还没推上去的条目冲掉
        const key = coll === 'products' ? 'id' : 'name'
        const localList = coll === 'products' ? this.getProducts()
          : (coll === 'customers' ? this.getCustomers() : this.getSuppliers())
        const merged = this.mergeList(localList, remote,
          x => x && (key === 'name' ? x.name : x.id),
          x => this._numOrZero(x && x.updatedAt))
        this.setCollLocal(coll, merged)
      }).catch(() => {})
    })
  },


  syncColl(coll, list) {
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    try { cloudColl.bulkSave(coll, list || []) } catch (e) {}
  },

  // ===== 云端为准，但只做「增量」同步 =====
  // 记录上次同步到的时间点，之后只拉改动过的单；首次或超过 6 小时才全量
  syncOrdersFromCloud(forceFull) {
    const c = this.globalData.cloud
    if (!c || !c.ready) return Promise.resolve(0)
    let pending = []
    try { pending = this._kvRead('pending_push', []) || [] } catch (e) { pending = [] }

    const lastAt = Number(this._kvRead('orders_sync_at', 0)) || 0
    const stale = !lastAt || (Date.now() - lastAt > 6 * 3600 * 1000)
    const since = (forceFull || stale) ? 0 : lastAt

    const loadPage = (page, acc) => cloudOrders.list({ page, size: 100, since }).then(res => {
      if (!res || !res.ok) return acc
      const list = C.arr(res.list).map(o => Object.assign({}, o, { id: o._id || o.id }))
      const all = acc.concat(list)
      if (list.length === 100 && page < 20) return loadPage(page + 1, all)
      return all
    }).catch(() => acc)

    return loadPage(1, []).then(all => {
      const data = this.getData()
      let changed = 0
      const map = {}
      ;C.arr(data.orders).forEach(o => { if (o && o.id) map[o.id] = o })
      all.forEach(o => {
        if (!o || !o.id) return
        if (o.status === 'deleted') { if (map[o.id]) { delete map[o.id]; changed++ } return }
        if (pending.indexOf(o.id) > -1) return   // 还没推上去的，先别覆盖
        const old = map[o.id]
        // 内容没变就不算改动，避免重复写盘、重复渲染（云函数就算没升级 since 也不会白跑）
        if (old && Number(old.updatedAt) === Number(o.updatedAt)) return
        map[o.id] = Object.assign({}, old || {}, o)
        changed++
      })
      if (since === 0 && !all.length) return 0
      if (since === 0) {
        // 全量同步：云端列表就是唯一真相，本机多出来的订单一律丢弃
        data.orders = all.filter(o => o && o.id && o.status !== 'deleted')
        changed = changed || 1
      } else {
        data.orders = Object.keys(map).map(k => map[k])
      }
      const maxAt = all.reduce((m, o) => Math.max(m, Number(o.updatedAt) || 0), since)
      this._kvWrite('orders_sync_at', maxAt || Date.now())
      if (changed) {
        const maxSeq = data.orders.reduce((m, o) => {
          const n = parseInt(String(o.id || '').replace(/\D/g, ''), 10) || 0
          return n > m ? n : m
        }, 0)
        data.seq = Math.max(maxSeq + 1, Number(data.seq) || 1)
        this._kvWrite('factory_data', data)
        this._subsCache = null
      }
      return changed
    })
  },
  // ===== 待补推队列：断网/云函数失败时先把单号记下来，联网后自动补推 =====
  // 云端优先：不再把改动排队等补推，直接标记离线并提示
  markPendingPush(orderId) {
    this.setCloud({ online: false })
    if (!this._offlineToastAt || Date.now() - this._offlineToastAt > 5000) {
      this._offlineToastAt = Date.now()
      try { wx.showToast({ title: '未连接云端，改动未保存', icon: 'none' }) } catch (e) {}
    }
  },

  // 离线弹窗只弹一次，点重试再拉一次
  showOfflineOnce() {
    if (this._offlineShown) return
    this._offlineShown = true
    wx.showModal({
      title: '无法连接云端',
      content: '数据都在云端，联网后才能使用。请检查网络后重试。',
      showCancel: false,
      confirmText: '重试',
      success: () => {
        this._offlineShown = false
        this.cloudPull(true)
      }
    })
  },

  clearPendingPush(orderId) {
    try {
      const list = this._kvRead('pending_push', [])
      const next = list.filter(x => x !== orderId)
      if (next.length !== list.length) this._kvWrite('pending_push', next)
    } catch (e) {}
  },

  // 云端就绪后，把之前没推上去的单子补推一遍
  // 补推队列已停用：云端为准，旧队列里残留的单号只会把过期数据推回去
  flushPendingPush() {
    try { this._kvWrite('pending_push', []) } catch (e) {}
  },

  pushOrderCloud(orderId, retry) {
    const c = this.globalData.cloud
    if (!c || !c.ready) {
      // 云端没连上：先记账，等连上再补推
      this.markPendingPush(orderId)
      return
    }
    // 同一单 600ms 内的多次改动合并成一次推送（连续点工序时别每次都打云函数）
    this._pushTimers = this._pushTimers || {}
    clearTimeout(this._pushTimers[orderId])
    this._pushTimers[orderId] = setTimeout(() => {
      delete this._pushTimers[orderId]
      this._doPushOrder(orderId, retry)
    }, 600)
  },

  _doPushOrder(orderId, retry, fromQueue) {
    const c = this.globalData.cloud
    if (!c || !c.ready) { this.markPendingPush(orderId); return }
    const o = this.getOrder(orderId)
    if (!o) { this.clearPendingPush(orderId); return }
    // 连续操作时云函数偶发超时，失败自动重试一次，避免云端停在旧版本
    const attempt = n => {
      try {
        cloudOrders.save(o).then(res => {
          if (res && res.ok) { this.setCloud({ online: true }); this.clearPendingPush(orderId); return }
          if (n > 0) setTimeout(() => attempt(n - 1), 1200)
          else this.markPendingPush(orderId)
        }).catch(() => {
          if (n > 0) setTimeout(() => attempt(n - 1), 1200)
          else this.markPendingPush(orderId)
        })
      } catch (e) { this.markPendingPush(orderId) }
    }
    attempt(retry == null ? 1 : retry)
  },

  removeOrderCloud(orderId) {
    const c = this.globalData.cloud
    if (!c || !c.ready) return
    try { cloudOrders.remove(orderId) } catch (e) {}
  },

  undoLast() {
    if (!this._undo || !this._undo.length) return null
    const item = this._undo.pop()
    if (item.kind === 'order') {
      const data = this.getData()
      const i = data.orders.findIndex(o => o.id === item.orderId)
      if (i < 0) return null
      data.orders[i] = Object.assign({}, item.order, { updatedAt: Date.now() })
      this.saveData(data)
      // 撤销也要同步到云端，否则其他手机还是撤销前的状态
      this.pushOrderCloud(item.orderId)
      this._subsCache = null
    } else if (item.kind === 'orders') {
      const data = this.getData()
      ;C.arr(item.data).forEach(s => {
        const i = data.orders.findIndex(o => o.id === s.id)
        if (i > -1) data.orders[i] = Object.assign({}, s.order, { updatedAt: Date.now() })
      })
      this.saveData(data)
      ;C.arr(item.data).forEach(s => this.pushOrderCloud(s.id))
      this._subsCache = null
    } else if (item.kind === 'stockItem') {
      const data = this.getData()
      const i = data.orders.findIndex(o => o.id === item.orderId)
      if (i > -1) data.orders[i] = item.order
      if (item.subId) data.orders = data.orders.filter(o => o.id !== item.subId)
      this.saveData(data)
      this._subsCache = null
      this.pushOrderCloud(item.orderId)
      if (item.subId) this.removeOrderCloud(item.subId)
      return item
    } else if (item.kind === 'products') {
      this.saveProducts(item.data)
    } else if (item.kind === 'customers') {
      this.saveCustomers(item.data)
    } else if (item.kind === 'suppliers') {
      this.saveSuppliers(item.data)
    }
    return item
  },

  getOrder(orderId) {
    return this.getData().orders.find(o => o.id === orderId)
  },

  getAllOrders() {
    return (this.getData().orders || []).filter(o => o && o.status !== 'deleted')
  },

  orderQty(order) {
    return C.arr(order.items).reduce((s, it) => s + (Number(it.quantity) || 0), 0)
  },


  // 某张单自己的送货总数（不含子单）
  ownShippedQty(order) {
    if (order.shipments && order.shipments.length) {
      return order.shipments.reduce((s, x) =>
        s + C.arr(x.items).reduce((t, i) => t + (Number(i.qty) || 0), 0), 0)
    }
    const byItem = C.arr(order.items).reduce((s, it) => s + (Number(it.deliveredQty) || 0), 0)
    if (byItem > 0) return byItem
    return order.status === 'done' ? this.orderQty(order) : 0
  },

  // 送货总数：母单要把已入库子单送掉的数量也算进去
  shippedQty(order) {
    let total = this.ownShippedQty(order)
    if (order && !order.isSub) {
      this.getSubs(order.id).forEach(s => { total += this.ownShippedQty(s) })
    }
    return total
  },

  // 某款产品的已送数量（母单要累加子单上同款产品的送货）
  deliveredOf(order, item) {
    if (!item) return 0
    let n = Number(item.deliveredQty) || 0
    if (order && !order.isSub) {
      this.getSubs(order.id).forEach(s => {
        C.arr(s.items).forEach(si => {
          if (si.productId === item.productId) n += Number(si.deliveredQty) || 0
        })
      })
    }
    return n
  },

  // 拆出去的子单（未删除）
  // 子单按母单建索引（每单渲染会查很多次，别每次都遍历全部订单）
  subsByParent() {
    if (this._subsCache) return this._subsCache
    const map = {}
    this.getAllOrders().forEach(o => {
      if (o.isSub && o.parentId && o.status !== 'deleted') {
        (map[o.parentId] = map[o.parentId] || []).push(o)
      }
    })
    this._subsCache = map
    return map
  },

  getSubs(parentId) {
    return this.subsByParent()[parentId] || []
  },

  // 这单从下单到现在持续了几天（下单当天算第 1 天）
  elapsedDays(order) {
    const start = order && order.createdAt
    if (!start) return 0
    const s = new Date(start + 'T00:00:00')
    const t = new Date(this.today() + 'T00:00:00')
    const diff = Math.floor((t - s) / 86400000)
    return Math.max(1, diff + 1)
  },

  // 已入库之后积压了几天：自「入库日」起算（1.9.53）
  // 老单没有 stockedAt 时回落到下单日，避免显示成 0 天
  stockedDays(order) {
    if (!order) return 1
    const start = order.stockedAt || order.createdAt
    if (!start) return 1
    const s = new Date(start + 'T00:00:00')
    const t = new Date(this.today() + 'T00:00:00')
    const diff = Math.floor((t - s) / 86400000)
    return Math.max(1, diff + 1)
  },


  // ===== 入库数量规则 =====
  // 工序实际完成数量（各工序做到的最少量）
  // 这一道工序要不要填数量（只有纸板到货、面纸印刷要）
  stepNeedsQty(name) {
    return C.QTY_STEPS.indexOf(name) > -1
  },

  // 本批的"基数"：纸板回来多少就出多少箱；彩箱还要看面纸印刷了多少，取小的
  // 代工类没有「纸板到货」这道工序，直接按订单数量
  // 一款由多种规格纸板做成时，「纸板到货」有多道（每种纸板一道），
  // 基数取各道到货数的最小值 —— 缺的纸板没到就做不出整箱
  stepBaseQty(item) {
    const steps = item.steps || []
    // 成品箱 / 代工：没有纸板到货，代工厂回来多少就是多少
    const dai = steps.filter(s => s.name === '代工')[0]
    if (dai) return Number(dai.doneQty) || 0
    const boards = steps.filter(s => s.name === '纸板到货')
    const paper = steps.filter(s => s.name === '面纸印刷')[0]
    if (!boards.length && !paper) return Number(item.quantity) || 0
    let base = 0
    if (boards.length) {
      // 多种纸板：按张数折算成能做多少箱（每箱用几张），再取最小
      const specs = C.boardSpecs(item)
      const perBox = {}
      specs.forEach(s => { perBox[s.key] = s.qty || 1 })
      let min = 0
      boards.forEach((s, i) => {
        const key = s.boardKey || 'main'
        const n = Number(s.doneQty) || 0
        // 张数 ÷ 每箱用几张 = 能做多少箱
        const boxes = Math.floor(n / (perBox[key] || 1))
        if (i === 0) min = boxes
        else min = Math.min(min, boxes)
      })
      base = min
    }
    if (paper) {
      const p = Number(paper.doneQty) || 0
      base = base ? Math.min(base, p || base) : p
    }
    return base
  },

  // 已完工数量：基数 × 工序完成比例（工序全部完成时就是基数本身）
  completedQtyOf(item) {
    if (!item) return 0
    const steps = item.steps || []
    if (!steps.length) return Number(item.quantity) || 0
    const base = this.stepBaseQty(item)
    if (!base) return 0
    const doneCount = steps.filter(s => s.status === 'done').length
    const cap = this.stockLimitOf(item)
    return Math.min(cap, Math.round(base * (doneCount / steps.length)))
  },

  // 实际入库数量（老数据没有这个字段时回落到订单数量）
  producedQtyOf(item) {
    if (!item) return 0
    const p = Number(item.producedQty)
    if (p > 0) return p
    // 没入库就是 0（以前回落成订单数量，导致"没入库也显示入库 500"）
    if (!item.stocked) return 0
    return Number(item.quantity) || 0
  },

  // 这一款是不是已经送完（可以标「已完成」了）
  // 口径：实际送出的数量 ≥ 这一款该送的数量
  //   该送多少：已入库按实际入库数算，没入库按订单数量算
  // 以前卡片上的「已完成」标签直接读 it.finished 这个标记，而 App 里从没代码把它置 true，
  // 结果是数据里带了 true 就一直显示「已完成」，哪怕一件都没送出去。
  // 现在改成实时按送货量判断，送没送完一眼就准。
  itemFinished(order, item) {
    if (!item) return false
    const qty = Number(item.quantity) || 0
    if (qty <= 0) return false
    const should = item.stocked ? this.producedQtyOf(item) : qty
    if (should <= 0) return false
    return this.deliveredOf(order, item) >= should
  },

  // 某产品当前还剩多少可送：所有已入库订单里「实际入库 - 已送」的总和。
  // 含两部分：正常还没送完的 + 超量生产多出来的。拆到子单的款在子单上算，母单那部分
  // shippableQty 会返回 0，不会重复计。
  productStockQty(productId) {
    if (!productId) return 0
    let n = 0
    this.getAllOrders().forEach(o => {
      C.arr(o.items).forEach(it => {
        if (!it || it.productId !== productId || !it.stocked) return
        n += this.shippableQty(o, it)
      })
    })
    return n
  },

  // 允许超量 10%：订单 1000 最多能入 1100
  // 注意：不能写 Math.ceil(qty * 1.1)，浮点会翻车（100*1.1=110.00000000000001，ceil 变 111）
  // 先乘 11（整数乘法）再除 10 取整，整百整千的数量也不会多算 1 个
  stockLimitOf(item) {
    return Math.ceil((Number(item.quantity) || 0) * 11 / 10)
  },

  // 整单工序完成比例（用于 90% 提前入库）
  completedRatio(order) {
    const items = order.items || []
    let ordered = 0
    let done = 0
    items.forEach(it => {
      const q = Number(it.quantity) || 0
      ordered += q
      done += Math.min(this.completedQtyOf(it), q)
    })
    return ordered > 0 ? done / ordered : 0
  },

  // 单款能否入库：这一款的工序完成 ≥90%，且还没入库
  itemRatio(item) {
    const q = Number(item.quantity) || 0
    if (!q) return 1
    return Math.min(this.completedQtyOf(item), q) / q
  },

  canStockItem(item, order) {
    if (!item) return false
    if (item.stocked) return false
    // 已经送完的款不用再入库（送货量不够说明还没送完，能送完的才算完）
    if (order && this.itemFinished(order, item)) return false
    if (item.finished) return false
    return this.itemRatio(item) >= 0.9
  },

  // 整单入库：所有还没入库的款都达到 90%
  canStockIn(order) {
    if (!order || order.status === 'done' || order.status === 'deleted') return false
    if (!C.arr(order.items).length) return false
    if (this.allStocked(order)) return false
    return order.items.every(it => it.stocked || this.canStockItem(it, order))
  },

  // 入库后的状态：全部送完才算 done，否则 stocked
  applyStockStatus(order) {
    const items = order.items || []
    if (!items.length) return
    const allDelivered = items.every(it => this.deliveredOf(order, it) >= this.producedQtyOf(it))
    order.status = allDelivered ? 'done' : 'stocked'
    order.stockedAt = order.stockedAt || this.today()
    if (allDelivered) order.deliveredAt = order.deliveredAt || this.today()
    else delete order.deliveredAt
  },

  // 所有款都入库了，就把子单自动收回母单（方案甲：整款拆走）
  autoMerge(orderId) {
    const data = this.getData()
    const order = data.orders.find(o => o.id === orderId)
    if (!order || order.isSub) return 0
    if (!(order.items || []).length) return 0
    if (!this.allStocked(order)) return 0
    if (!this.getSubs(orderId).length) return 0
    return this.mergeSubOrders(orderId)
  },

  // 单款入库：把这一款拆成子单入库（母单这款标记为已入库、数量归到子单）
  stockItemIn(orderId, index, qty) {
    const data = this.getData()
    const parent = data.orders.find(o => o.id === orderId)
    if (!parent) return null
    if (parent.status === 'done' || parent.status === 'deleted') return null
    const it = (parent.items || [])[index]
    if (!it || it.stocked) return null
    // 入库前拍个快照，填错数量能撤销
    let parentSnap = null
    try { parentSnap = JSON.parse(JSON.stringify(parent)) } catch (e) {}
    // 登记各款的入库前信息，供「回到进行中」还原
    this.markStockRecs(parent)

    const ordered = Number(it.quantity) || 0
    const limit = this.stockLimitOf(it)
    let n = (qty == null) ? this.completedQtyOf(it) : Number(qty)
    if (!n || n < 0) n = 0
    if (n > limit) n = limit
    if (n <= 0) return null

    // 只剩这一款没入库，就直接整单入库，不拆子单
    const left = C.arr(parent.items).filter(x => !x.stocked)
    if (left.length <= 1) {
      const qtys = {}
      const i = (parent.items || []).indexOf(it)
      qtys[i] = n
      this.stockIn(orderId, qtys)
      return null
    }

    let sub = data.orders.find(o => o.isSub && o.parentId === parent.id &&
      o.status !== 'deleted' && C.arr(o.items).some(x => x.productId === it.productId))
    const now = Date.now()

    if (!sub) {
      const copy = JSON.parse(JSON.stringify(it))
      copy.quantity = n
      copy.originalQty = n
      copy.stocked = true
      copy.producedQty = n
      copy.deliveredQty = 0
      copy.splitQty = 0
      copy.finished = false
      if (n < ordered) copy.shortQty = ordered - n
      else delete copy.shortQty
      copy.steps = C.arr(copy.steps).map(s => Object.assign({}, s, { status: 'done', doneQty: Math.min(n, ordered) }))
      const id = 'ORD-' + String(data.seq || 1).padStart(3, '0')
      data.seq = (data.seq || 1) + 1
      sub = {
        id,
        customer: parent.customer,
        orderNo: parent.orderNo || '',
        status: 'stocked',
        isSub: true,
        parentId: parent.id,
        createdAt: this.today(),
        stockedAt: this.today(),
        items: [copy],
        shipments: [],
        updatedAt: now
      }
      data.orders.unshift(sub)
    } else {
      const si = sub.items.find(x => x.productId === it.productId)
      si.producedQty = (Number(si.producedQty) || 0) + n
      if (si.producedQty < ordered) si.shortQty = ordered - si.producedQty
      else delete si.shortQty
      sub.status = 'stocked'
      sub.updatedAt = now
    }

    // 母单这一款：整款拆走 → 货记在子单里，母单不再重复送货
    it.splitQty = (Number(it.splitQty) || 0) + n
    it.producedQty = n
    it.stocked = true
    it.finished = false
    it.deliveredQty = Number(it.deliveredQty) || 0
    it.steps = C.arr(it.steps).map(s => Object.assign({}, s, { status: 'done', doneQty: Math.min(n, ordered) }))
    if (n < ordered) it.shortQty = ordered - n
    else delete it.shortQty

    parent.updatedAt = now
    if (parentSnap) {
      this.recordUndo('stockItem', { orderId: parent.id, order: parentSnap, subId: sub && sub.id }, '单款入库')
    }
    this.persistLocal(data)
    this.pushOrderCloud(parent.id)
    if (sub && sub.id) this.pushOrderCloud(sub.id)
    this.autoMerge(parent.id)
    return sub
  },

  // ===== 已入库 → 回到进行中（1.9.91）=====
  // 每款订单在【被标记入库】时，把自己的入库前状态记成一条短文本（存在该款上），
  // 「回到进行中」按钮就靠这些文本还原。不用 JSON 块：体积小、云端控制台里也看得懂。
  // 文本格式： producedQty|shortQty|splitQty|finished|deliveredQty|工序状态:完成数,工序状态:完成数
  // 例：       96|0|0|0|0|done:100,done:96
  encodeStockRec(it) {
    const steps = C.arr(it.steps)
      .map(s => (s.status || '') + ':' + (Number(s.doneQty) || 0))
      .join(',')
    return [
      Number(it.producedQty) || 0,
      Number(it.shortQty) || 0,
      Number(it.splitQty) || 0,
      it.finished ? 1 : 0,
      Number(it.deliveredQty) || 0,
      steps
    ].join('|')
  },

  decodeStockRec(rec) {
    const p = String(rec || '').split('|')
    return {
      producedQty: Number(p[0]) || 0,
      shortQty: Number(p[1]) || 0,
      splitQty: Number(p[2]) || 0,
      finished: p[3] === '1',
      deliveredQty: Number(p[4]) || 0,
      steps: String(p[5] || '').split(',').filter(Boolean).map(x => {
        const i = x.indexOf(':')
        return { status: x.slice(0, i), doneQty: Number(x.slice(i + 1)) || 0 }
      })
    }
  },

  // 入库时登记：给所有还没入库的款记一条文本（已记过的不覆盖，保留「最初未入库」的状态）
  markStockRecs(order) {
    if (!order) return
    ;C.arr(order.items).forEach(it => {
      if (it.stocked || it._stk) return
      it._stk = this.encodeStockRec(it)
    })
    if (!order._stk) order._stk = order.status || 'active'
  },

  // 已入库的母单可以「回到进行中」（子单不行，它由母单管）
  canBackToActive(order) {
    if (!order || order.isSub) return false
    return order.status === 'stocked'
  },

  // 回到进行中：按各款记下的文本还原，订单从「已入库」流回「进行中」
  backToActive(orderId) {
    const data = this.getData()
    const order = data.orders.find(o => o.id === orderId)
    if (!order || order.isSub || order.status !== 'stocked') return null
    let restored = 0

    let exact = true
    ;C.arr(order.items).forEach(it => {
      if (it._stk) {
        // 有记录：精确还原入库前的状态
        const r = this.decodeStockRec(it._stk)
        it.producedQty = r.producedQty
        if (r.shortQty) it.shortQty = r.shortQty
        else delete it.shortQty
        it.splitQty = r.splitQty
        it.finished = r.finished
        it.deliveredQty = r.deliveredQty
        // 工序按位置还原，工序名保持不变
        it.steps = C.arr(it.steps).map((s, i) => {
          const rec = r.steps[i]
          if (!rec) return s
          return Object.assign({}, s, { status: rec.status, doneQty: rec.doneQty })
        })
        it.stocked = false
      } else {
        // 老订单没留记录：尽力还原（数量无法还原，只能清标记）
        exact = false
        it.stocked = false
        it.finished = false
        it.splitQty = 0
        delete it.shortQty
      }
      delete it._stk
      restored++
    })

    // 订单本身：状态还原到入库前
    order.status = order._stk || 'active'
    delete order._stk
    delete order.stockedAt
    delete order.deliveredAt

    // 入库时拆出去的子单一并清掉（回到「从未入库」就没有子单了）
    const subIds = data.orders.filter(o => o.isSub && o.parentId === orderId && o.status !== 'deleted').map(o => o.id)
    data.orders = data.orders.filter(o => !(o.isSub && o.parentId === orderId && o.status !== 'deleted'))

    // 入库时被合并进来的送货记录（merged 标记的）也撤掉
    if (Array.isArray(order.shipments)) {
      order.shipments = order.shipments.filter(sh => !sh.merged)
    }

    order.updatedAt = Date.now()
    this.persistLocal(data)
    this.pushOrderCloud(order.id)
    subIds.forEach(id => this.removeOrderCloud(id))

    return { ok: true, restored: restored, exact: exact }
  },

  // 整单入库：所有还没入库的款一起入库
  stockIn(orderId, qtys) {
    const changed = this.updateOrder(orderId, order => {
      this.markStockRecs(order)
      ;C.arr(order.items).forEach((it, i) => {
        // 已经入过库的（含刚合并进来的子单）不再改数量
        if (it.stocked && Number(it.producedQty) > 0) return
        const ordered = Number(it.quantity) || 0
        const limit = this.stockLimitOf(it)
        let qty = (qtys && qtys[i] != null) ? Number(qtys[i]) : this.completedQtyOf(it)
        if (!qty || qty < 0) qty = 0
        if (qty > limit) qty = limit
        it.stocked = true
        it.producedQty = qty
        if (qty < ordered) it.shortQty = ordered - qty
        else delete it.shortQty
      })
      this.applyStockStatus(order)
    })
    this.autoMerge(orderId)
    return changed
  },

  // 超量生产且订单要求已送完、还剩超量的货 → 卡片标「库存」
  hasStockExtra(order) {
    // 订单要的送完了、还剩下多做的货，才显示「库存」
    return C.arr(order.items).some(it => {
      const ordered = Number(it.quantity) || 0
      const produced = this.producedQtyOf(it)
      const sent = this.deliveredOf(order, it)
      return produced > ordered && sent >= ordered && sent < produced
    })
  },

  allStocked(order) {
    return (order.items || []).length > 0 && order.items.every(it => it.stocked)
  },

  // 是否还有拆出去的子单
  hasSubOrders(orderId) {
    return this.getAllOrders().some(o => o.isSub && o.parentId === orderId && o.status !== 'deleted')
  },

  // 把子单合并回母单：一款一个数量，入库数按实际做的算（方案甲）
  mergeSubOrders(parentId) {
    const data = this.getData()
    const parent = data.orders.find(o => o.id === parentId)
    if (!parent) return 0
    const subs = data.orders.filter(o => o.isSub && o.parentId === parentId && o.status !== 'deleted')
    if (!subs.length) return 0

    ;C.arr(parent.items).forEach(it => {
      const ordered = Number(it.originalQty) || Number(it.quantity) || 0
      const subItems = []
      subs.forEach(s => {
        C.arr(s.items).forEach(si => {
          if (si.productId === it.productId) subItems.push(si)
        })
      })
      const subProduced = subItems.reduce((t, si) => t + this.producedQtyOf(si), 0)
      const subDelivered = subItems.reduce((t, si) => t + (Number(si.deliveredQty) || 0), 0)
      // 这款是被整款拆走的（splitQty>0），货全在子单里；否则货在母单自己身上
      const ownProduced = Number(it.splitQty) > 0 ? 0 : (it.stocked ? this.producedQtyOf(it) : 0)
      const produced = subProduced > 0 ? subProduced : ownProduced

      it.quantity = ordered
      it.originalQty = ordered
      it.splitQty = 0
      it.stocked = true
      it.producedQty = produced
      it.deliveredQty = (Number(it.deliveredQty) || 0) + subDelivered
      it.finished = false
      if (produced < ordered) it.shortQty = ordered - produced
      else delete it.shortQty
      it.steps = C.arr(it.steps).map(s => Object.assign({}, s, { status: 'done', doneQty: Math.min(produced, ordered) }))
    })

    const mergedShipments = []
    subs.forEach(s => {
      C.arr(s.shipments).forEach(sh => {
        const items = C.arr(sh.items).map(row => {
          const si = (s.items || [])[row.index]
          const pi = (parent.items || []).findIndex(x => x.productId === (si && si.productId))
          if (pi < 0) return null
          return { index: pi, qty: row.qty }
        }).filter(Boolean)
        if (items.length) mergedShipments.push({ date: sh.date, items, merged: true })
      })
    })
    parent.shipments = (parent.shipments || []).concat(mergedShipments)

    const subIds = subs.map(s => s.id)
    parent.updatedAt = Date.now()
    data.orders = data.orders.filter(o => !(o.isSub && o.parentId === parentId))
    this.applyStockStatus(parent)
    this.persistLocal(data)
    // 合并后：母单推云，子单从云上删掉，避免别的手机还看到残留子单
    this.pushOrderCloud(parent.id)
    subIds.forEach(id => this.removeOrderCloud(id))
    return subs.length
  },

  // 这款还能送多少：被整款拆到子单里的，母单这边可送量为 0
  shippableQty(order, item) {
    if (!item) return 0
    // 没入库就不能送货（以前这里会回落成订单数量，导致"未入库也能送"）
    if (!item.stocked) return 0
    // 整款拆到子单里的，母单这边可送量为 0
    if (!order.isSub && Number(item.splitQty) > 0) return 0
    return Math.max(0, this.producedQtyOf(item) - this.deliveredOf(order, item))
  },
  addShipment(orderId, rows, label) {
    const order = this.updateOrder(orderId, o => {
      const items = o.items || []
      const list = []
      rows.forEach(r => {
        const it = items[r.index]
        if (!it || !r.qty) return
        // 送货上限 = 实际入库数量（超量生产的也能送）；拆到子单的部分不在母单送
        const left = this.shippableQty(o, it)
        const qty = Math.min(Number(r.qty), left)
        if (qty <= 0) return
        it.deliveredQty = (Number(it.deliveredQty) || 0) + qty
        list.push({ index: r.index, qty })
      })
      if (!list.length) return
      o.shipments = o.shipments || []
      o.shipments.push({ date: this.today(), items: list })
      // 实际入库的全部送完才算完成（超量的也要送完）
      if (items.every(it => (Number(it.deliveredQty) || 0) >= this.producedQtyOf(it))) {
        o.status = 'done'
        o.deliveredAt = this.today()
      }
    }, label || '送货')
    // 子单送了货，母单的送货状态跟着更新
    if (order && order.isSub && order.parentId) this.refreshParentStatus(order.parentId)
    return order
  },

  // 子单送货后，重算母单状态（全部送完才是已完成）
  refreshParentStatus(parentId) {
    const data = this.getData()
    const parent = data.orders.find(o => o.id === parentId)
    if (!parent || parent.isSub) return
    if (!this.allStocked(parent)) return
    this.applyStockStatus(parent)
    parent.updatedAt = Date.now()
    this.persistLocal(data)
    this.pushOrderCloud(parent.id)
  },

  // ================= 产品 =================
  getProducts() {
    return this._kvRead('product_archive', [])
  },

  // 收货地址已彻底移除（1.9.101）：产品的默认收货地址一并清掉
  saveProducts(list) {
    if (!this.requireOnline()) return
    const next = C.arr(list).map(p => {
      const o = Object.assign({}, p)
      delete o.addrPreset
      return o
    })
    this._kvWrite('product_archive', next)
    this.syncColl('products', next)
    this.cloudPush()
  },

  getProduct(id) {
    return this.getProducts().find(p => p.id === id) || null
  },

  // 客户-系列 排序：有客户的排前面；先比客户，再比系列，最后按编号
  compareProductCustomerSeries(a, b) {
    const pa = a || {}
    const pb = b || {}
    const ca = C.arr(pa.customers)[0] || ''
    const cb = C.arr(pb.customers)[0] || ''
    if (!ca !== !cb) return ca ? -1 : 1
    let r = String(ca).localeCompare(String(cb), 'zh-Hans-CN')
    if (r) return r
    r = String(pa.series || '').localeCompare(String(pb.series || ''), 'zh-Hans-CN')
    if (r) return r
    return String(pa.id || '').localeCompare(String(pb.id || ''))
  },

  // 产品改编号后，把订单里指向旧编号的明细改到新编号（含已完成订单，只改引用不改数量）
  remapProductId(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return 0
    const data = this.getData()
    const dirty = []
    let count = 0
    C.arr(data.orders).forEach(o => {
      if (!o || o.status === 'deleted') return
      let hit = false
      C.arr(o.items).forEach(it => {
        if (it && it.productId === oldId) {
          it.productId = newId
          hit = true
          count++
        }
      })
      if (hit) { o.updatedAt = Date.now(); dirty.push(o.id) }
    })
    if (dirty.length) {
      this._kvWrite('factory_data', data)
      dirty.forEach(id => this.pushOrderCloud(id))
    }
    return count
  },

  // 产品档案保存后，把描述性字段同步到「未完成」订单里的同款产品。
  // 不动数量、工序进度、入库/送货状态，避免改坏生产记录。
  syncProductToOpenOrders(product) {
    if (!product || !product.id) return
    const data = this.getData()
    const dirty = []
    C.arr(data.orders).forEach(o => {
      if (!o || o.status === 'done' || o.status === 'deleted') return
      let hit = false
      C.arr(o.items).forEach(it => {
        if (!it || it.productId !== product.id) return
        it.productName = product.name || it.productName
        it.craft = product.craft || it.craft
        it.boxType = product.boxType || it.boxType
        it.flute = product.flute || it.flute
        if (product.paperColor != null) it.paperColor = product.paperColor
        it.sizeL = Number(product.sizeL) || 0
        it.sizeW = Number(product.sizeW) || 0
        it.sizeH = Number(product.sizeH) || 0
        it.tang = product.tang != null ? Number(product.tang) : it.tang
        it.boardL = Number(product.boardL) || 0
        it.boardW = Number(product.boardW) || 0
        it.twoPiece = !!product.twoPiece
        it.crease = product.crease || ''
        it.creaseValue = product.creaseValue || ''
        it.boards = C.arr(product.boards).filter(b => b && (b.L || b.W)).map(b => ({
          L: Number(b.L) || 0,
          W: Number(b.W) || 0,
          qty: Number(b.qty) || 1,
          crease: b.crease || '',
          creaseValue: b.creaseValue || ''
        }))
        hit = true
      })
      if (hit) { o.updatedAt = Date.now(); dirty.push(o.id) }
    })
    if (!dirty.length) return
    this._kvWrite('factory_data', data)
    dirty.forEach(id => this.pushOrderCloud(id))
  },

  upsertProducts(items) {
    const list = this.getProducts()
    const map = new Map(list.map(p => [p.id, p]))
    let added = 0
    let updated = 0
    items.forEach(it => {
      if (!it || !it.id) return
      if (map.has(it.id)) {
        map.set(it.id, Object.assign({}, map.get(it.id), it))
        updated++
      } else {
        map.set(it.id, it)
        added++
      }
    })
    this.saveProducts(Array.from(map.values()))
    return { added, updated, total: map.size }
  },

  removeProduct(id) {
    this.saveProducts(this.getProducts().filter(p => p.id !== id))
  },

  // ================= 客户 =================
  getCustomers() {
    let list = []
    try {
      const raw = wx.getStorageSync('customer_list')
      if (raw) list = JSON.parse(raw)
    } catch (e) {}
    return C.arr(list).map(c => (typeof c === 'string'
      ? { name: c, contact: '', phone: '' }
      : c))
  },

  // 手动排序规则（客户/系列/二级）：统一存 ui_orders，跟随云端同步
  getUiOrders() {
    let o = {}
    try {
      const raw = wx.getStorageSync('ui_orders')
      o = raw ? JSON.parse(raw) : {}
    } catch (e) { o = {} }
    return {
      customer: C.arr(o.customer),
      series: o.series || {},
      sub: o.sub || {}
    }
  },

  saveUiOrders(patch) {
    if (!this.requireOnline()) return
    const cur = this.getUiOrders()
    const next = {
      customer: patch.customer !== undefined ? patch.customer : cur.customer,
      series: patch.series !== undefined ? patch.series : cur.series,
      sub: patch.sub !== undefined ? patch.sub : cur.sub
    }
    wx.setStorageSync('ui_orders', JSON.stringify(next))
    this.cloudPush()
  },

  // 老版本把三种顺序分别存在本机：搬到 ui_orders，之后只认这一份
  migrateUiOrders() {
    if (wx.getStorageSync('ui_orders')) return
    const customer = C.arr(wx.getStorageSync('product_customer_order'))
    const series = wx.getStorageSync('product_series_order') || {}
    const sub = wx.getStorageSync('product_sub_order') || {}
    if (!customer.length && !Object.keys(series).length && !Object.keys(sub).length) return
    wx.setStorageSync('ui_orders', JSON.stringify({ customer, series, sub }))
  },

  // 产品镜像一次性同步：旧版逐条写会超时，镜像只写进去一部分；
  // 每个版本首次连上云端时补一次全量
  mirrorSyncOnce() {
    try {
      if (wx.getStorageSync('mirror_synced_ver') === C.APP_VERSION) return
      wx.setStorageSync('mirror_synced_ver', C.APP_VERSION)
      this.syncColl('products', this.getProducts())
    } catch (e) {}
  },

  // 客户清单（按产品档案里长按拖拽保存的顺序排，未参与的排后面）
  getCustomersOrdered() {
    const list = this.getCustomers()
    const saved = this.getUiOrders().customer
    if (!saved.length) return list
    const pos = {}
    saved.forEach((n, i) => { pos[n] = i })
    return list.slice().sort((a, b) => {
      const ia = pos[a && a.name]
      const ib = pos[b && b.name]
      const ha = ia === undefined
      const hb = ib === undefined
      if (ha && hb) return 0
      if (ha) return 1
      if (hb) return -1
      return ia - ib
    })
  },

  getCustomer(name) {
    return this.getCustomers().find(c => c.name === name) || null
  },

  // 收货地址已彻底移除（1.9.101）：写入时一并清掉，避免老数据被重新带回来
  saveCustomers(list) {
    if (!this.requireOnline()) return
    const next = C.arr(list).map(c => {
      const o = (typeof c === 'string') ? { name: c, contact: '', phone: '' } : Object.assign({}, c)
      delete o.addresses
      return o
    })
    this._kvWrite('customer_list', next)
    this.syncColl('customers', next)
    this.cloudPush()
  },

  // ================= 供应商 =================
  getSuppliers() {
    return this._kvRead('supplier_list', [])
  },

  saveSuppliers(list) {
    if (!this.requireOnline()) return
    this._kvWrite('supplier_list', list || [])
    this.syncColl('suppliers', list)
    this.cloudPush()
  },

  getSupplier(name) {
    return this.getSuppliers().find(s => s.name === name) || null
  },

  getServiceSuppliers() {
    const SERVICE = ['代印', '成品箱']
    return this.getSuppliers().filter(s => C.arr(s.types).some(t => SERVICE.indexOf(t) > -1))
  },

  // 代工厂（老数据）
  getFactories() {
    try {
      const raw = wx.getStorageSync('factory_list')
      if (raw) return JSON.parse(raw)
    } catch (e) {}
    return []
  },

  saveFactories(list) {
    if (!this.requireOnline()) return
    wx.setStorageSync('factory_list', JSON.stringify(list || []))
    this.cloudPush()
  },

  // 代工信息记在订单明细上（item.factoryName）
  // 所以统计某代工厂一律按明细汇总，不要读订单层
  factoryItems(order, name) {
    return C.arr(order.items).filter(it => it.factoryName === name)
  },


  // ================= 常备预警 =================
  getStockAlerts() {
    return this._kvRead('stock_alerts', [])
  },

  saveStockAlerts(list) {
    if (!this.requireOnline()) return
    this._kvWrite('stock_alerts', list || [])
    this.cloudPush()
  },

  hasStockAlert(productId) {
    return this.getStockAlerts().some(a => a.productId === productId)
  },

  // 生成 / 刷新常备预警（同一产品只保留一条，数量按最新情况更新）
  addStockAlert(productId, orderId, qty) {
    const p = this.getProduct(productId)
    if (!p || !p.stockItem) return
    const alerts = this.getStockAlerts()
    const exist = alerts.find(a => a.productId === productId)
    if (exist) {
      exist.qty = Number(qty) || 0
      if (orderId) exist.orderId = orderId
      this.saveStockAlerts(alerts)
      return
    }
    alerts.unshift({
      id: 'A' + Date.now(),
      productId,
      productName: p.name,
      orderId,
      qty: Number(qty) || 0,
      date: this.today()
    })
    this.saveStockAlerts(alerts)
  },

  // 常备预警规则：常备款的现有库存 ≤ 该产品自己设定的「预警数量」就预警。
  // 预警数量在产品编辑页勾选「常备款」时手动录入（存在产品上 stockAlertQty），
  // 没设置过时用默认阈值 C.STOCK_ALERT_THRESHOLD（300）。
  checkStockAlerts(productIds, orderId) {
    ;C.arr(productIds).forEach(pid => {
      const p = this.getProduct(pid)
      if (!p || !p.stockItem) return
      const th = Number(p.stockAlertQty) || C.STOCK_ALERT_THRESHOLD
      const stock = this.productStockQty(pid)
      if (stock > th) return
      this.addStockAlert(pid, orderId, th)
    })
  },

  removeStockAlert(id) {
    this.saveStockAlerts(this.getStockAlerts().filter(a => a.id !== id))
  },

  // ===== 搜索（1.9.16）=====
  // 空格分词，每个词都要命中；忽略大小写。空关键词视为命中
  matchKeywords(text, keyword) {
    const kw = String(keyword || '').trim().toLowerCase()
    if (!kw) return true
    const t = String(text || '').toLowerCase()
    return kw.split(/\s+/).filter(Boolean).every(w => t.indexOf(w) > -1)
  },

  // 订单的搜索文本：单号、客户、加急、产品编号/名称/PO
  orderSearchText(o) {
    if (!o) return ''
    return [
      o.id, o.orderNo, o.customer, o.urgent ? '加急' : '',
      C.arr(o.items).map(it => [it.productId, it.productName, it.po].filter(Boolean).join(' ')).join(' ')
    ].filter(Boolean).join(' ')
  },

  // 产品的搜索文本：编号、名称、工艺、箱型、楞型、面纸、客户、备注
  productSearchText(p) {
    if (!p) return ''
    return [
      p.id, p.name, p.craft, p.boxType, p.flute, p.paperColor, p.note,
      (p.customers || []).join(' ')
    ].filter(Boolean).join(' ')
  },
  // 订单卡片视图（订单页与看板共用）
  orderCardData(o) {
    // 母单把每一款都显示出来，已经入库的款单独标注，别让人以为还在做
    const items = o.items || []
    const qty = items.reduce((s, it) => s + (Number(it.quantity) || 0), 0)
    const shipped = this.shippedQty(o)
    const days = this.elapsedDays(o)
    // 已入库的颜色/天数自入库日算，其余按持续天数
    const isStocked = o.status === 'stocked'
    const ageDays = isStocked ? this.stockedDays(o) : days

    let cls = ''
    // 文案要短，太长了会把单号挤到第二行
    let statusText = '已持续 ' + days + ' 天'
    if (o.status === 'paused') { cls = 'paused'; statusText = '暂缓 ' + days + ' 天' }
    else if (o.status === 'done') { cls = 'done'; statusText = '已完成 ' + days + ' 天' }
    else if (isStocked) { cls = 'stocked'; statusText = '已入库 ' + ageDays + ' 天' }

    return {
      id: o.id,
      orderNo: o.orderNo || '',
      customer: o.customer || '其他',
      createdAt: o.createdAt || '',
      elapsedDays: days,
      // 卡片模板要按订单状态决定显隐（如已完成的单不再显示加急标签），
      // 以前漏了这个字段，模板里 item.status 恒为 undefined
      status: o.status || '',
      isSub: !!o.isSub,
      parentId: o.parentId || '',
      earlyFinish: !!o.earlyFinish,
      earlyReason: o.earlyReason || '',
      shortQty: o.shortQty || 0,
      stockTag: this.hasStockExtra(o),
      items: items.map(it => {
        const q = Number(it.quantity) || 0
        const d = Number(it.deliveredQty) || 0
        const p = this.getProduct(it.productId)
        const totalQty = Number(it.originalQty) || q
        const doneQty = Math.min(totalQty, (Number(it.splitQty) || 0) + d)
        if (o.isSub) {
          // 子单是从母单拆出来的入库款，同样按「已送 / 实际入库」显示
          const subStock = this.producedQtyOf(it) || q
          const subSent = this.deliveredOf(o, it)
          return {
            productId: it.productId || '',
            productName: it.productName || '',
            quantity: q,
            totalQty: q,
            doneQty: q,
            doneQtyProd: q,
            splitQty: 0,
            // 子单的款：按实际送出的量判断送完没送完
            finished: subSent >= subStock,
            showProgress: false,
            lowStock: false,
            stockedTag: true,
            stockedQty: subStock,
            sentQty: subSent,
            overQty: Math.max(0, subStock - q),
            qtyText: subSent + ' / ' + subStock
          }
        }
        const doneProd = this.completedQtyOf(it)   // 已做完多少个（纸板/面纸定的基数 × 工序进度）
        const stockQty = this.producedQtyOf(it)
        // 已入库的款显示「已送 / 实际入库」——超量生产的也能直接看出还剩多少没送；
        // 没入库的款显示「已生产 / 订单量」
        const sent = it.stocked ? this.deliveredOf(o, it) : d
        return {
          productId: it.productId || '',
          productName: it.productName || '',
          quantity: q,
          totalQty,
          doneQty,
          doneQtyProd: doneProd,
          producedQty: stockQty,
          stockedTag: !!it.stocked,
          stockedQty: stockQty,
          overQty: Math.max(0, doneProd - q),
          splitQty: Number(it.splitQty) || 0,
          // 「已完成」按实际送货量判断：没全部送完就不能标完成
          finished: this.itemFinished(o, it),
          showProgress: false,
          lowStock: !!(p && p.stockItem) && q > 0 && d / q >= 0.8 && d < q,
          sentQty: sent,
          qtyText: it.stocked ? (sent + ' / ' + stockQty) : (doneProd + ' / ' + q)
        }
      }),
      qty,
      shipped,
      urgent: !!o.urgent,
      poText: items.map(it => it.po).filter(Boolean).join('、'),
      // 加急优先（红）> 已完成（绿）> 按天数渐变
      ageStyle: this.cardAgeVars(o, ageDays),
      cls,
      statusText
    }
  },

  // ===== 卡片色卡（1.9.48）=====
  // 按订单状态各走一条色带，颜色越「重」代表积压越久。天数与卡片上显示的
  // 「已持续 N 天 / 已入库 N 天」一致：进行中/已完成自下单日起算，
  // 已入库自「入库日」起算（stockedDays，1.9.53），保证颜色和数字对得上。
  // 起点都避开了过浅的颜色：浅青 / 浅黄在白底卡片上可读性差。
  // - 加急：固定红（优先级最高，不随天数变）
  // - 已完成：固定绿（事件语义里绿=完成，固定不动）
  // - 已入库：0~15 天 青 → 深紫，>15 天常驻深紫（送不完积压越久越紫）
  // - 进行中：1~5 天 浅黄 → 橙红，5~15 天 橙红 → 深红，>15 天常驻深红
  // - 暂缓：中性灰蓝（明确「搁置中」，不参与 aging）
  // 取色实现见下方 _ageHsl / cardAgeColor / cardAgeVars

  _hsl(c) {
    // 色相归一化到 [0,360)：5~15 天那段会用到 -4（=356），
    // 虽然 CSS 规范里 hsl 接受负色相，但归一化更稳
    const h = ((c[0] % 360) + 360) % 360
    return 'hsl(' + h.toFixed(1) + ', ' + c[1].toFixed(1) + '%, ' + c[2].toFixed(1) + '%)'
  },

  _ramp(from, to, t) {
    return [
      from[0] + (to[0] - from[0]) * t,
      from[1] + (to[1] - from[1]) * t,
      from[2] + (to[2] - from[2]) * t
    ]
  },

  // 卡片状态色的 HSL 三元组（1.9.66 重构：供三档派生用）
  _ageHsl(o, days) {
    if (!o) return [217, 11, 48]
    if (o.urgent) return [350, 79, 59]              // #e94560 固定红
    if (o.status === 'done') return [145, 61, 49]   // #2ecc71 固定绿
    if (o.status === 'paused') return [217, 11, 48] // #6b7688 中性灰蓝
    const d = Math.max(1, Number(days) || 1)
    if (o.status === 'stocked') {
      const t = Math.min(1, (d - 1) / 14)
      return this._ramp([187, 72, 78], [274, 42, 42], t)
    }
    if (d > 15) return [348, 70, 45]
    if (d <= 5) return this._ramp([45, 100, 82], [14, 72, 56], (d - 1) / 4)
    return this._ramp([14, 72, 56], [-12, 70, 45], (d - 5) / 10)
  },

  // 卡片取色（外框 / 左侧色带用）
  cardAgeColor(o, days) {
    return this._hsl(this._ageHsl(o, days))
  },

  // 三档联动（1.9.66 建立；1.9.68 归一化；1.9.69 改成「部分联动」）
  //   --age      外框 + 左侧色带 = 状态本色（随天数变化，是主要的「重度」信号）
  //   --age-soft 卡片上半部底色   = 明度 94 往下压一点，压多少取决于主题色有多深
  //   --age-mid  中间隔断色带     = 比上半部固定深 7 个明度
  //
  // 【演进过程，别再走回头路】
  //   1) 起初用「本色 +24 / −9」加减明度：结果随本色漂移——浅色顶到 96 近乎纯白、
  //      深色只到 69 发闷，两头都不对。
  //   2) 改成固定明度 94 / 87：一致性有了，但深色主题（如 17 天的深紫）上半部又显得太淡，
  //      和厚重的外框不搭。
  //   3) 现在：以「本色明度低于 78」的差值作为 depth，明度最多往下压 9 档，
  //      所以浅色主题仍是 94（很淡），深色主题压到 85~86（更有分量），既有统一感又有层次。
  cardAgeVars(o, days) {
    const b = this._ageHsl(o, days)
    const depth = Math.max(0, 78 - b[2])                                  // 0 ~ 36
    const softL = Math.round(Math.max(85, Math.min(94, 94 - depth * 0.25)))
    const softS = Math.min(40, Math.round(b[1] * 0.30 + depth * 0.40))
    const midL = softL - 7
    const midS = Math.min(52, Math.round(b[1] * 0.50 + depth * 0.30))
    const soft = [b[0], softS, softL]
    const mid = [b[0], midS, midL]
    return '--age:' + this._hsl(b) + ';--age-soft:' + this._hsl(soft) + ';--age-mid:' + this._hsl(mid) + ';'
  },
  // ================= 字体大小 =================
  // 0 标准 / 1 大 / 2 特大。没手动选过时：管理员标准，其他人都默认特大（车间看得清）
  getFontLevel() {
    const raw = wx.getStorageSync('font_level')
    if (raw === '' || raw === null || raw === undefined) {
      return wx.getStorageSync('role') === 'admin' ? 0 : 2
    }
    const v = parseInt(raw, 10)
    return (v === 1 || v === 2) ? v : 0
  },

  getFontClass() {
    const lv = this.getFontLevel()
    // 标准字号也给个类名（fs-0），方便只对标准模式收紧间距；大/超大模式保持原样
    return lv === 2 ? 'fs-2' : (lv === 1 ? 'fs-1' : 'fs-0')
  },

  // ================= 我的称呼 =================
  // 管理员在「用户管理」里靠这个认出设备，避免只看到一串 openid
  getUserNickname() {
    try { return wx.getStorageSync('user_nickname') || '' } catch (e) { return '' }
  },

  // 设备型号（品牌+机型），用户管理里用来区分「谁在哪台设备上」
  getDeviceLabel() {
    try {
      const info = wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync()
      const brand = String(info.brand || '').trim()
      const model = String(info.model || '').trim()
      if (!model) return brand
      if (!brand || brand.toLowerCase() === model.toLowerCase()) return model
      return brand + ' ' + model
    } catch (e) { return '' }
  },

  // 把微信昵称 / 机型上报到云端（称呼由管理员在「用户管理」里命名，客户端不碰）
  reportUserProfile(nickname, avatar) {
    const nick = String(nickname != null ? nickname : this.getUserNickname()).trim().slice(0, 20)
    const dev = this.getDeviceLabel()
    const av = String(avatar != null ? avatar : (wx.getStorageSync('user_avatar') || '')).trim()
    if (nick) { try { wx.setStorageSync('user_nickname', nick) } catch (e) {} }
    if (av) { try { wx.setStorageSync('user_avatar', av) } catch (e) {} }
    // 云端只有一个显示字段 name：昵称自动填入后，管理员手动改过的不会被覆盖
    this.cloudCall('setMyName', { nickname: nick, device: dev, avatar: av }).catch(() => {})
    return nick
  },

  // 昵称是否已经取过（取过就不再拦）
  hasNickname() {
    return !!this.getUserNickname()
  },

  setUserNickname(nickname, avatar) {
    const nick = String(nickname || '').trim().slice(0, 20)
    if (!nick && !avatar) return false
    this.reportUserProfile(nick, avatar)
    return true
  },

  getUserAvatar() {
    try { return wx.getStorageSync('user_avatar') || '' } catch (e) { return '' }
  },

  // 隐私保护指引：后台没申报的信息类型，对应接口会被直接禁用。
  // 这里只做「查状态 + 打开协议页」；同意动作交给微信官方弹窗（triggerPrivacyAuth 触发）。
  checkPrivacySetting() {
    return new Promise(resolve => {
      if (!wx.getPrivacySetting) { resolve({ needAuthorization: false }); return }
      wx.getPrivacySetting({
        success: res => resolve({ needAuthorization: !!res.needAuthorization, contractName: res.privacyContractName || '' }),
        fail: () => resolve({ needAuthorization: false })
      })
    })
  },

  openPrivacyContract() {
    if (!wx.openPrivacyContract) return
    wx.openPrivacyContract({ fail: () => {} })
  },
  // 连上云端时：机型自动上报（不需要用户点任何东西）
  // 称呼（怎么叫他）由管理员在「用户管理」里命名，使用者不需要知道这件事
  promptUserName() {
    this.reportUserProfile()
  },

  // ================= 工作年 =================
  getWorkYears() {
    return this._kvRead('work_years', {})
  },

  saveWorkYears(obj) {
    if (!this.requireOnline()) return
    this._kvWrite('work_years', obj || {})
    this.cloudPush()
  },

  workYearRange(year) {
    const cfg = this.getWorkYears()[String(year)] || {}
    return {
      start: cfg.start || (String(year) + '-01-01'),
      end: cfg.end || this.today()
    }
  },

  // ================= 日期 =================
  now() {
    const d = new Date()
    const pad = n => (n < 10 ? '0' + n : '' + n)
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
  },

  today() {
    return this.now()
  },

  month() {
    return this.now().slice(0, 7)
  }
})
