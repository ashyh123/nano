import type { VaultDomain } from "@pa/protocol";

/**
 * Synthetic corpus + labelled questions for Vault recall regression tests.
 * Everything here is invented: never paste real QQ messages or browser history into this file.
 */
export interface VaultRecallDoc {
  id: string;
  domain: VaultDomain;
  title: string;
  text: string;
}

export interface VaultRecallCase {
  query: string;
  /** Any of these docs in the top 5 counts as a hit; empty means "nothing relevant exists". */
  expected: string[];
}

export const VAULT_RECALL_DOCS: VaultRecallDoc[] = [
  { id: "q01", domain: "qq", title: "运维群", text: "昨晚部署又失败了，回滚到上个版本才好" },
  { id: "q02", domain: "qq", title: "运维群", text: "服务器一直报 502，重启 nginx 就恢复了" },
  { id: "q03", domain: "qq", title: "运维群", text: "证书下周三到期，记得续期" },
  { id: "q04", domain: "qq", title: "硬件群", text: "显卡驱动装不上的话先进安全模式卸载旧驱动" },
  { id: "q05", domain: "qq", title: "硬件群", text: "这个内存条超频之后老是蓝屏" },
  { id: "q06", domain: "qq", title: "硬件群", text: "机械键盘轴体推荐茶轴，办公室不吵" },
  { id: "q07", domain: "qq", title: "生活群", text: "周末去爬山吗，天气预报说是晴天" },
  { id: "q08", domain: "qq", title: "生活群", text: "公司楼下新开的火锅店味道不错" },
  { id: "q09", domain: "qq", title: "生活群", text: "房东说下个月房租涨三百" },
  { id: "q10", domain: "qq", title: "生活群", text: "高铁票已经抢到了，初二回家" },
  { id: "q11", domain: "qq", title: "生活群", text: "哈哈哈哈哈" },
  { id: "q12", domain: "qq", title: "生活群", text: "有没有人在，出来聊聊" },
  { id: "q13", domain: "qq", title: "生活群", text: "什么问题都可以在群里问" },
  { id: "q14", domain: "qq", title: "读书群", text: "三体第二部比第一部好看多了" },
  { id: "q15", domain: "qq", title: "读书群", text: "推荐一本讲时间管理的书" },
  { id: "q16", domain: "qq", title: "工作群", text: "季度汇报改到周五下午三点" },
  { id: "q17", domain: "qq", title: "工作群", text: "报销单要附上发票原件" },
  { id: "q18", domain: "qq", title: "工作群", text: "新同事下周一入职，帮忙准备一台电脑" },
  { id: "b01", domain: "browser", title: "向量数据库选型对比", text: "Milvus Qdrant pgvector 性能评测" },
  { id: "b02", domain: "browser", title: "SQLite FTS5 全文检索教程", text: "trigram 分词器与中文搜索" },
  { id: "b03", domain: "browser", title: "如何提高睡眠质量", text: "睡前少看手机，保持规律作息" },
  { id: "b04", domain: "browser", title: "日本签证办理流程", text: "单次旅游签证所需材料清单" },
  { id: "b05", domain: "browser", title: "Rust 异步编程入门", text: "tokio 运行时与 Future 原理" },
  { id: "b06", domain: "browser", title: "Kubernetes 滚动更新", text: "Deployment 发布策略与健康检查" },
  { id: "b07", domain: "browser", title: "房贷利率调整公告", text: "存量房贷利率批量下调说明" },
  { id: "b08", domain: "browser", title: "红烧肉的家常做法", text: "五花肉焯水，冰糖炒糖色" },
  { id: "b09", domain: "browser", title: "Docker 网络模式详解", text: "bridge host overlay 的区别" },
  { id: "b10", domain: "browser", title: "跑步膝盖疼怎么办", text: "髂胫束综合征的拉伸方法" },
  { id: "b11", domain: "browser", title: "个人所得税年度汇算", text: "专项附加扣除填报指南" },
  { id: "b12", domain: "browser", title: "AI 编程助手横评", text: "代码补全与重构能力对比" },
];

export const VAULT_RECALL_CASES: VaultRecallCase[] = [
  { query: "上周群里聊了什么部署问题？", expected: ["q01"] },
  { query: "服务器报502是怎么解决的", expected: ["q02"] },
  { query: "证书什么时候到期", expected: ["q03"] },
  { query: "有没有人说过显卡驱动安装失败怎么解决", expected: ["q04"] },
  { query: "谁的内存超频以后蓝屏了", expected: ["q05"] },
  { query: "办公室用什么机械键盘比较好", expected: ["q06"] },
  { query: "周末爬山的天气怎么样", expected: ["q07"] },
  { query: "公司附近哪家火锅好吃", expected: ["q08"] },
  { query: "房租要涨多少", expected: ["q09"] },
  { query: "我的高铁票买到了吗", expected: ["q10"] },
  { query: "群里推荐过关于时间管理的书吗", expected: ["q15"] },
  { query: "季度汇报改到哪天了", expected: ["q16"] },
  { query: "报销需要发票吗", expected: ["q17"] },
  { query: "新同事哪天入职", expected: ["q18"] },
  { query: "我最近看过哪些关于向量数据库的网页", expected: ["b01"] },
  { query: "SQLite怎么做中文搜索", expected: ["b02"] },
  { query: "怎么改善睡眠", expected: ["b03"] },
  { query: "办日本签证需要哪些材料", expected: ["b04"] },
  { query: "之前看的Rust异步教程在哪", expected: ["b05"] },
  { query: "房贷利率下调了吗", expected: ["b07"] },
  { query: "红烧肉怎么做", expected: ["b08"] },
  { query: "跑步以后膝盖疼", expected: ["b10"] },
  { query: "AI编程工具哪个好", expected: ["b12"] },
  { query: "Docker bridge", expected: ["b09"] },
  { query: "签证", expected: ["b04"] },
  { query: "量子纠缠的实验结果是什么", expected: [] },
  { query: "我的护照号码是多少", expected: [] },
  { query: "宠物疫苗打了没有", expected: [] },
  { query: "钢琴课学费多少钱", expected: [] },
  { query: "什么时候去看牙医", expected: [] },
];
