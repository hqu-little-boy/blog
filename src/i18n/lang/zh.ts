import type { UIStrings } from "../types";

export default {
  nav: {
    home: "首页",
    posts: "文章",
    tags: "标签",
    about: "关于",
    tools: "渲染",
    compile: "编译",
    stats: "统计",
    archives: "归档",
    search: "搜索",
  },
  post: {
    publishedAt: "发布于",
    updatedAt: "更新于",
    sharePostIntro: "分享本文：",
    sharePostOn: "分享到 {{platform}}",
    sharePostViaEmail: "通过邮件分享",
    tagLabel: "标签",
    backToTop: "回到顶部",
    goBack: "返回上一页",
    editPage: "编辑本页",
    previousPost: "上一篇",
    nextPost: "下一篇",
  },
  pagination: {
    prev: "上一页",
    next: "下一页",
    page: "页码",
    jumpTo: "跳转到页面",
    jump: "跳转",
    firstPage: "首页",
    lastPage: "末页",
    confirm: "确定",
    cancel: "取消",
    pageTotal: "第 {{current}} 页 / 共 {{total}} 页",
    pageInputLabel: "输入页码 (1 - {{total}})",
  },
  home: {
    socialLinks: "社交链接",
    featured: "最新文章",
    recentPosts: "最新文章",
    allPosts: "查看全部文章",
  },
  footer: {
    copyright: "版权所有",
    allRightsReserved: "保留所有权利。",
  },
  pages: {
    tagTitle: "标签",
    tagDesc: "所有包含该标签的文章",

    tagsTitle: "全部标签",
    tagsDesc: "文章中使用的所有分类标签。",

    postsTitle: "文章列表",
    postsDesc: "所有发布的文章集合。",

    archivesTitle: "归档",
    archivesDesc: "按时间归档的历史文章。",

    toolsTitle: "在线渲染工具",
    toolsDesc: "支持 LaTeX、Graphviz、Mermaid、HTML 与 SVG 在线渲染。",

    compileTitle: "在线编译器",
    compileDesc: "支持 C、C++ 与 Rust 的在线编译运行与汇编查看。",

    statsTitle: "创作统计",
    statsDesc: "记录每日提交、文章产出、连续活跃天数与知识领域分布。",

    searchTitle: "搜索",
    searchDesc: "输入关键词搜索文章...",
  },
  a11y: {
    skipToContent: "跳转到正文",
    openMenu: "打开菜单",
    closeMenu: "关闭菜单",
    toggleTheme: "切换主题",
    searchPlaceholder: "搜索文章...",
    noResults: "未找到相关文章",
    goToPreviousPage: "前往上一页",
    goToNextPage: "前往下一页",
    goToPage: "前往第 {{page}} 页",
    openPageJump: "快速跳转页码",
  },
  notFound: {
    title: "404 未找到页面",
    message: "抱歉，您访问的页面不存在或已被移除",
    goHome: "返回首页",
  },
} satisfies UIStrings;
