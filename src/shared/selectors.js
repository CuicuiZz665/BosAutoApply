// 集中管理页面选择器。
//
// BOSS 直聘的前端页面结构会不定期改版，如果自动化脚本"找不到职位卡片"
// 或"找不到打招呼输入框"，通常只需要更新本文件里的选择器即可，不用改动
// 其余逻辑。每一项都提供了若干候选选择器（数组），脚本会依次尝试，
// 建议保留多个候选以提高兼容性。
//
// 排查方法：在职位搜索页按 F12 打开开发者工具，用"选中元素"工具点击对应
// 区域，把新的 class / 结构补充进对应数组即可。
const BOSS_SELECTORS = {
  // 职位列表容器
  jobListContainer: ['.job-list-box', '.search-job-result', '#main'],

  // 单个职位卡片
  jobCard: ['.job-card-wrapper', '.job-card-box', '.job-primary'],

  // 卡片内：职位名称
  jobTitle: ['.job-name', '.job-title'],

  // 卡片内：公司名称
  // 新版列表（/web/geek/jobs）：公司简称在 .boss-info 区块内的 .boss-name；
  // 旧版列表（/web/geek/job）：.company-name
  companyName: ['.boss-info .boss-name', '.boss-name', '.company-name', '.company-text .name'],

  // 卡片内：薪资（新版为 .job-salary，旧版为 .salary）。
  // 注意：新版部分卡片薪资数字用图标字体渲染，textContent 只剩"-K"这类残缺
  // 文本，此时脚本按"薪资不可解析"处理（不做薪资过滤），属已知限制。
  jobSalary: ['.job-salary', '.salary'],

  // 卡片内：标签（学历/经验/技能标签等），用于关键词匹配
  jobTags: ['.tag-list', '.job-labels', '.job-card-footer .info-desc'],

  // 卡片内：职位描述简介（如果列表页有展示）
  jobDesc: ['.info-desc', '.job-desc'],

  // 卡片上直接可点击的"打招呼/立即沟通"按钮（部分列表样式会直接展示）
  cardChatButton: ['.btn-startchat', '.start-chat-btn'],

  // 新版 /web/geek/jobs 页：点击卡片后右侧展开的职位详情抽屉，
  // "立即沟通"按钮（a.op-btn-chat）在抽屉里而不在卡片上
  jobDetailDrawer: ['.job-detail-container', '.job-detail-box'],
  drawerChatButton: ['a.op-btn-chat', '.op-btn-chat'],

  // 新版页面点"立即沟通"后先弹的二级确认框（标题"开聊提醒"），
  // 点确认后 BOSS 才真正建立会话并发送默认招呼语
  chatRemindDialogTitleHints: ['开聊提醒'],
  chatRemindDialogConfirmTexts: ['开聊', '继续沟通', '确定', '确认'],

  // 翻页：下一页按钮
  nextPageButton: ['.options-pages a.ui-icon-arrow-right:not(.disabled)', '.next-page:not(.disabled)'],

  // 聊天对话框（点击打招呼后弹出/跳转的会话面板）
  chatDialog: ['.dialog-container', '.chat-panel', '.im-chat-panel'],

  // 聊天输入框。
  // 旧版聊天页是 <textarea>；新版职位页（/web/geek/jobs）的聊天抽屉用的是
  // contenteditable 富文本编辑器（div），必须靠下面的候选命中——
  // 脚本会自动区分两种编辑器并用不同方式输入。
  // 若仍打不进字，请 F12 选中输入框，把它的 class 补充到下面。
  chatInput: [
    '.chat-input textarea',
    '.im-editor-input',
    'textarea.input-area',
    '.chat-input [contenteditable="true"]',
    '.chat-editor [contenteditable="true"]',
    '[contenteditable="true"]' // 兜底：页面上可见的第一个富文本编辑器
  ],

  // 聊天发送按钮（找不到时脚本会回退为：可见且文字恰为"发送"的元素 / 回车键）
  chatSendButton: ['.chat-input .send-btn', '.btn-send', '.send-message-btn'],

  // 一些"已沟通/继续沟通"之类的按钮文案，用来判断这个岗位是否已经打过招呼
  alreadyChattedTextHints: ['继续沟通', '已发送', '继续聊'],

  // 顶部搜索框：任务开始时会自动把关键词填进去并触发搜索，
  // 这样用户不用先手动在 BOSS 页面里搜好再打开插件
  searchInput: ['#new-search-keyword', 'input[placeholder*="搜索"]', '.search-input input', '.search-form-wrap input'],
  searchButton: ['.search-form-wrap .search-btn', 'button.search-btn', '.btn-search'],

  // 点击卡片上的"打招呼"快捷按钮后，BOSS 有时会直接用【消息通知-设置招呼语】里配置的
  // 默认话术发送，并弹出"已向BOSS发送消息"确认框，而不是给出一个可编辑的输入框——
  // 这种情况下我们的自定义话术不会生效，只能识别这个弹窗、确认已送达，然后关闭继续下一个。
  autoSentDialogHints: ['已向BOSS发送消息', '已发送消息'],
  autoSentDialogStayButtonTexts: ['留在此页'],
  autoSentDialogContinueButtonTexts: ['继续沟通'],

  // 其余可能挡住流程的通用弹窗（完善简历提示、活动弹窗等）的关闭方式
  genericDialogCloseTexts: ['我知道了', '知道了', '关闭', '暂不', '以后再说', '取消'],
  genericDialogCloseIconSelectors: ['.dialog-close', '.icon-close', '.close-btn', '.ui-icon-close'],

  // 顶部"薪资待遇"筛选下拉：点开后弹出一个选项面板，选项文案形如"15-25K"。
  // 我们会在这些选项里挑一个和用户设置的期望薪资区间重叠最多的档位并点击应用，
  // 这样搜索结果本身就是被平台筛过的，而不是等结果出来再靠脚本二次过滤。
  salaryFilterTriggerTexts: ['薪资待遇'],
  filterDropdownPanel: ['.filter-panel', '.condition-panel', '.dropdown-panel', '.popover-inner', '.filter-select-dropdown'],
  filterOptionItem: ['li', 'a', 'span.option', '.option-item'],
  filterConfirmButtonTexts: ['确定', '确认'],

  // 卡片内：职位区域（形如"北京·海淀·中关村"），用于区域二次过滤
  // 新版为 .company-location，旧版为 .job-area
  jobArea: ['.company-location', '.job-area', '.job-card-left .company-info span'],

  // 同样是顶部筛选下拉，用精确/包含文本匹配来选中对应选项（不像薪资那样需要按数值区间挑档位）
  jobTypeFilterTriggerTexts: ['求职类型'],
  experienceFilterTriggerTexts: ['工作经验'],
  degreeFilterTriggerTexts: ['学历要求'],

  // 公司规模 / 融资阶段：单选（如"100-499人"、"已上市"），复用同一套下拉选择逻辑
  companyScaleFilterTriggerTexts: ['公司规模'],
  financeStageFilterTriggerTexts: ['融资阶段'],

  // "区域"/"行业"筛选（多选）：点开后逐个勾选，再点确定。
  // 输入"海淀"这类简称也能命中"海淀区"选项（包含匹配）。
  // 若页面上没有对应筛选项（如行业），运行时只记 warn 跳过，不会出错。
  districtFilterTriggerTexts: ['区域'],
  // 新版页面行业筛选的标签文案是「公司行业」（选中后可能显示已选值）
  industryFilterTriggerTexts: ['公司行业', '行业'],

  // 新版 /web/geek/jobs 页面的区域筛选已改版：不再是"点「区域」弹下拉"，
  // 而是常驻展开的行内选择器「工作区域」——.filter-city-area >
  // .city-area-dropdown > .area-dropdown-item 里的 li 即区县 chip，
  // 点击立即生效、可多选、无确定按钮（URL 记 multiBusinessDistrict=）。
  // 选中过的 chip 文字会带"(全)"后缀，读取/匹配时要剥掉；
  // 「城市和区域」「地铁」是面板内的切换 tab，「不限」是重置项，都不是区县。
  cityAreaPanel: ['.filter-city-area', '.city-area-select'],
  cityAreaDistrictChips: ['.area-dropdown-item li', '.city-area-dropdown li']
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = BOSS_SELECTORS;
}
