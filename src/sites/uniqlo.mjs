/**
 * 优衣库中国（uniqlo.cn）—— 站点适配器。
 *
 * 合并前的 `uniql` 仓库就是这个站点：抓取、字段映射、文案、图片档位规则、
 * 内嵌字体、报告开关，全都散在 src/api.mjs + src/cli.mjs + src/images.mjs +
 * src/fonts.mjs + web/ 里。合并后**只有抓取与站点口味**留在这一层，
 * 其余（历史库、图片缓存、单文件报告、终端表格）都归 src/core/。
 *
 * 站点适配器要提供什么，见 docs/REPORT-CONTRACT.md 与 src/sites/index.mjs 的说明。
 */

import { UA, sleep } from '../core/http.mjs';

const SEARCH_ENDPOINT =
  'https://d.uniqlo.cn/p/hmall-sc-service/search/searchWithDescriptionAndConditions/zh_CN';

/**
 * 站点本身是前端渲染的 SPA，HTML 里拿不到价格，但它的搜索接口是公开的 JSON POST，
 * 无需登录、无需 token，直接调用即可拿到「原价 / 现价 / 标签 / 限时窗口」。
 * 注意：站点前面挂了腾讯云 EdgeOne 的 WAF，会拦截明显的爬虫 UA，所以要发一个
 * 真实浏览器的 UA（那份 UA 现在与图片/字体共用一份，见 core/http.mjs），
 * 并带上 Origin / Referer。
 */
async function post(body, { retries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(SEARCH_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA,
          Origin: 'https://www.uniqlo.cn',
          Referer: 'https://www.uniqlo.cn/',
          Accept: 'application/json, text/plain, */*',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = JSON.parse(await res.text());
      if (!json.success) throw new Error(`接口返回失败: ${json.msg || json.msgCode}`);
      return json;
    } catch (err) {
      lastErr = err;
      if (i < retries - 1) await sleep(800 * (i + 1));
    }
  }
  throw new Error(`请求优衣库接口失败: ${lastErr.message}`);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
/** 接口的时间戳有的版本给数字、有的给数组；统一成毫秒时间戳，没有就是 null */
const timestamp = (v) => {
  const n = Array.isArray(v) ? Number(v[0]) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const IMAGE_BASE = 'https://www.uniqlo.cn';

/** 降价标签。限时特优是短期活动价，超值精选是清仓价（会一路降到底）。 */
const TAGS = {
  time_doptimal: '限时特优',
  concessional_rate: '超值精选',
  new_product: '新作商品',
  pickUp: '门店自提',
  revision: '修改裤长',
};

/** 抓取哪些标签下的商品（sync 的商品池） */
const SALE_TAGS = ['time_doptimal', 'concessional_rate'];

/** 把接口返回的商品对象整理成我们自己的结构 */
// ═══ 详情页核实真实库存 ═══
// 搜索接口的 `size` 数组是「SKU 清单」（各颜色并集），不是库存——2026-10-05 用户连报两次
// 「筛某码有、点进去没有」。详情页另有两个接口给出真相，这里只对「可疑」商品调用：
//   · SPU 查询：SKU 清单（productId → omsSkuCode）
//   · 库存查询：每个 SKU 的实际库存量（>0 才算有货）
const SPU_ENDPOINT = 'https://d.uniqlo.cn/p/product/i/product/spu/pc/query';
const STOCK_ENDPOINT = 'https://d.uniqlo.cn/p/stock/stock/query/zh_CN';
// 各渠道库存字段：配送中心 / 在途 / 门店自提 / 预售…… 任一 >0 都算能买到
// ⚠️ 2026-10-05 修：原先这份清单**漏了 skuStocks / expressSkuStocks / bplStocks** ——
// 真正装快递（线上）库存的就是它们。漏掉之后会把「线上有货」判成「全售罄」
//（我一度据此下了「线上库存全是 0」的错误结论，其实只是没看对字段）。
// preorder 系列是**预售**（还没到货），不算「现在能买」，故排除。
const STOCK_CHANNELS = ['skuStocks', 'expressSkuStocks', 'bplStocks', 'dcSkuStocks', 'transitSkuStocks', 'bplSitSkuStocks', 'bplWithoutPreorderSkuStocks', 'bplDcSkuStocks', 'realTotalStock', 'realBplStock'];

/** 限流并发：最多 limit 个 worker 同时跑 fn（上千次核实要靠它把时间压下来） */
async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k], k);
    }
  }));
}

async function querySpu(productCode) {
  const res = await fetch(`${SPU_ENDPOINT}/${productCode}/zh_CN`, {
    headers: { 'User-Agent': UA, Origin: 'https://www.uniqlo.cn', Referer: 'https://www.uniqlo.cn/product-detail.html', Accept: 'application/json, text/plain, */*' },
    signal: AbortSignal.timeout(30000),
  });
  return (await res.json()).resp?.[0]?.rows || [];
}

async function queryStock(productCode) {
  const res = await fetch(STOCK_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA, Origin: 'https://www.uniqlo.cn', Referer: 'https://www.uniqlo.cn/product-detail.html', Accept: 'application/json, text/plain, */*' },
    body: JSON.stringify({ distribution: 'EXPRESS', productCode, type: 'DETAIL' }),
    signal: AbortSignal.timeout(30000),
  });
  return res.json();
}

/**
 * 核实一件可疑商品的真实在售尺码。
 * @returns 精确的 sizeCodes 数组；全部售罄返回 []；问不到/映射失败返回 null（保留原样）
 */
async function exactStockCodes(productCode, sizeCodes, vocab) {
  try {
    const rows = await querySpu(productCode);
    const stock = await queryStock(productCode);
    const maps = stock.resp?.[0] || {};
    const inStock = new Set();
    for (const key of STOCK_CHANNELS) {
      for (const [skuId, qty] of Object.entries(maps[key] || {})) if (Number(qty) > 0) inStock.add(skuId);
    }
    if (!inStock.size) return [];
    // omsSkuCode 的尺码段（倒数第 5~3 位两位数字）**直接就是词表码**：
    // 04→SMA004(M)、05→SMA005(L)、06→SMA006(XL)……实测与官网商品页一致。
    // 绝不能再拿传进来的 sizeCodes 当阶梯排序取下标 —— 那份数组正是**会虚报**的来源，
    // 阶梯一旦残缺（例如只剩 SMA003），下标整体错位，映射出来的码全是错的。
    const out = new Set();
    for (const r of rows) {
      if (!inStock.has(r.productId)) continue;
      const sizeCode = 'SMA0' + String(r.omsSkuCode).slice(-5, -3);
      if (vocab.has(sizeCode)) out.add(sizeCode);
    }
    return out.size ? [...out] : null;
  } catch {
    return null;
  }
}

/**
 * 商品名：取官网**完整标题**里「截到货号为止」那一段。
 *
 * 官网搜索结果的标题长这样（`productName4zhCN`）：
 *   「男装/男女同款 UT Disney x F1®印花T恤/短袖T恤 488131  超值精选 3XL,XS,4XL,S 白色,珊瑚红色,」
 * 结构是 `{人群前缀} {name4zhCN} {货号}  {标签} {在售尺码} {颜色},` —— 货号后面那串是
 * **搜索结果的装饰**（标签/尺码/颜色），不是名字的一部分，所以截到货号为止。
 * 实测 100/100 件都能在标题里找到货号；找不到时退回 name4zhCN。
 *
 * 2026-10-06 用户：「商品名，写成和官网一样的，比如
 * 男装/男女同款 UT Disney x F1®印花T恤/短袖T恤 488131，这种，我有一次说只保留斜杠
 * 前面的，现在用户反馈说要全的」。此前 `name` 存的是 `name4zhCN`（「UT Disney x
 * F1®印花T恤/短袖T恤」），**少了人群前缀和货号**；而卡片那边还会再按斜杠截一刀
 * （见 ProductCard 的 shownName），两道叠起来才是用户看到的样子。两处都改了。
 */
function fullProductName(p) {
  const raw = String(p.productName4zhCN || p.productName || '').trim();
  const code = String(p.code ?? '').trim();
  const i = code ? raw.indexOf(code) : -1;
  const cut = i >= 0 ? raw.slice(0, i + code.length) : raw;
  return cut.replace(/\s+/g, ' ').trim() || String(p.name4zhCN || p.name || '').trim();
}

function normalize(p) {
  return {
    productCode: p.productCode,
    code: p.code,
    // 官网完整标题截到货号为止（见 fullProductName 的注释）。
    // 版面上的截断交给 CSS 的省略号与 title 提示，数据这一层不再自作主张砍名字。
    name: fullProductName(p),
    season: p.season4zhCN || p.season || '',
    sex: p.sex4zhCN || '',
    material: p.material4zhCN || '',
    image: p.mainPic ? IMAGE_BASE + p.mainPic : '',
    colors: (p.styleText4zhCN || []).map((s) => s.trim()),
    sizeRange: [p.minSize4zhCN, p.maxSize4zhCN].filter(Boolean).join(' ~ '),
    // 在售尺码的**内部码**（SMA003 这种）。接口给的 `size` 数组是「有货的码」，
    // 已核对：在售[XS] 全部[XS,S,M,L] 这类样本确实是有货的子集。
    // 显示名（S / 110cm）在这里不翻译，原样存进库，翻译放在 sizeInfo 里——
    // 这样以后映射表改了不用重新抓一遍。
    sizeCodes: (p.size || []).slice(),
    identities: p.identity || [],
    // 接口给的一串分类码（混着营销标，如 LIMITED_K / NEW_ARR）。**先原样带过来**，
    // 到 sync() 里再拿词表去对 —— normalize 这层看不见词表。
    categoryCodes: p.categoryCode || [],
    originPrice: num(p.originPrice), // 官方原价。优衣库原价不会上调，所以历史最高原价 ≈ 上市价
    minPrice: num(p.minPrice), // 现价（多色/多码中的最低价）
    maxPrice: num(p.maxPrice),
    monthlySales: num(p.monthlySales),
    totalSales: num(p.sales),
    inStock: p.stock === 'Y',
    storeStock: p.productStoreStockFlag === 'Y',
    limitedBegin: timestamp(p.timeLimitedBegin),
    limitedEnd: timestamp(p.timeLimitedEnd),
    url: `https://www.uniqlo.cn/product-detail.html?productCode=${p.productCode}`,
  };
}

/**
 * 搜索商品。
 * @param {object} opts
 * @param {string} [opts.description] 关键词或商品吊牌编号
 * @param {string[]} [opts.identity]  标签过滤，如 ['concessional_rate']
 */
async function search({ description = '', identity = [], page = 1, pageSize = 100, rank = 'overall' } = {}) {
  const qs = new URLSearchParams();
  if (description) qs.set('description', description);
  qs.set('searchType', '1');
  const json = await post({
    url: `/search.html?${qs}`,
    pageInfo: { page, pageSize, withSideBar: 'N' },
    belongTo: 'pc',
    rank,
    priceRange: { low: 0, high: 0 },
    color: [],
    size: [],
    season: [],
    material: [],
    sex: [],
    categoryFilter: {},
    identity,
    insiteDescription: '',
    exist: [],
    searchFlag: true,
    description,
  });
  const products = (json.resp?.[1] || []).map(normalize);
  const total = json.resp?.[2]?.productSum ?? products.length;
  return { products, total };
}

/** 抓取某个标签下的全部商品，自动翻页 */
async function fetchAllByTag(tag, { pageSize = 100, onPage } = {}) {
  const all = [];
  let page = 1;
  let total = Infinity;
  while (all.length < total) {
    const { products, total: t } = await search({ identity: [tag], page, pageSize, rank: 'overall' });
    total = t;
    if (products.length === 0) break;
    all.push(...products);
    onPage?.({ tag, page, got: products.length, have: all.length, total });
    if (page * pageSize >= total) break;
    page++;
    await sleep(250); // 别把人家接口打太狠
  }
  return all;
}

/** 按 productCode 去重，同一件商品在结果里可能因分类不同出现多次 */
function dedupe(products) {
  const map = new Map();
  for (const p of products) {
    const prev = map.get(p.productCode);
    if (!prev) {
      map.set(p.productCode, p);
      continue;
    }
    // 保留价格更低的那个记录，并合并标签
    const better = p.minPrice < prev.minPrice ? p : prev;
    better.identities = [...new Set([...prev.identities, ...p.identities])];
    map.set(p.productCode, better);
  }
  return [...map.values()];
}

/** 接口形状 → 核心认的规范形状（见 docs/REPORT-CONTRACT.md 第四节） */
function toCanonical(p) {
  return {
    productCode: p.productCode,
    code: p.code,
    name: p.name,
    brand: '',
    sports: '',
    season: p.season,
    sizeRange: p.sizeRange,
    sizeCodes: p.sizeCodes,
    url: p.url,
    image: p.image,
    images: p.image ? [p.image] : [],
    tags: p.identities || [],
    // 报告不渲染、但值得留档的字段进 extra：不进 payload，不会撑大单文件报告
    // （`fullName` 2026-10-06 删掉了：name 现在本身就是官网完整标题，
    //   再存一份「更完整的」已经没意义，而且全项目没人读它）
    extra: {
      sex: p.sex,
      material: p.material,
      colors: p.colors,
      maxPrice: p.maxPrice,
      totalSales: p.totalSales,
      storeStock: p.storeStock,
      limitedBegin: p.limitedBegin,
      limitedEnd: p.limitedEnd,
    },
    originPrice: p.originPrice,
    price: p.minPrice,
    monthlySales: p.monthlySales,
    inStock: p.inStock,
  };
}

/**
 * 图片档位：官方只提供 80（120x160）和 561（1200x1600）两个能用的档，
 * 中间档实测 404。80 档在大图视图里根本不够看（卡片在 1440 宽是 318px、
 * 单列窄屏能到 513px，Retina 下要 600~1000px 的源图），所以用 561。
 * 档位写在路径里：`.../main/first/561/1.jpg`。
 */
const sizeVariant = (imageUrl, size) => imageUrl.replace(/\/first\/\d+\//, `/first/${size}/`);

/**
 * 中文字体：官网在用的思源黑体（Apache-2.0，可以从优衣库自己的 CDN 拿到），
 * 按页面实际用字裁剪成 woff2 内嵌进报告。
 *
 * 取两档就够：正文 Regular，强调 Medium。优衣库中文的强调用的是 Medium，
 * 不是 Bold —— 标题规则是 `b,h1..h5,th{font-family:LTMedium;font-weight:400}`，
 * 汉字从不压重黑。所以这里把 Medium 挂到 700 这个槽位上，让 font-weight:700
 * 的汉字落在 Medium 上，正好是官网的观感。
 */
const FONTS = {
  family: 'Source Han Sans CN',
  /**
   * **站名**（报头左上角那个 GoodPrices）单独一个字体 —— 用户 2026-10-06：
   * 「good prices 用这个网站的那种高高长长的字体」（指的是 hermes-agent.nousresearch.com）。
   *
   * 那家用的 Rules Gothic Condensed 是 Blaze Type 的**付费商业字体**
   * （MyFonts 上按 Webfont & Desktop 卖，没有免费/非商业档），不能拿来用。
   * 挑了 Fjalla One —— **SIL Open Font License 1.1**，免费、可商用、可嵌入、可改，
   * 观感上也是压缩展示体、笔画重、x 高度高，最贴「高高长长」。
   *
   * 只裁 `text` 里那几个字母 → 2~3 KB，对首屏没有影响。
   */
  faces: [
    { weight: 400, file: 'SourceHanSansCN-Regular.otf', url: 'https://www.uniqlo.cn/public/bin/Font-syht/SourceHanSansCN-Regular.otf' },
    { weight: 700, file: 'SourceHanSansCN-Medium.otf', url: 'https://www.uniqlo.cn/public/bin/Font-syht/SourceHanSansCN-Medium.otf' },
  ],
  // 这里原来有个 wordmark 字段，给报头那个站名单独嵌一套字体（先是 Fjalla One，
  // 后来是像素字体 Pixelify Sans）。2026-10-06 用户要回到「点阵 + 普通字体」那一版，
  // 站名改回系统字体栈，这个字段就没人用了 —— 删掉。
  // 顺带的好处：报告里少内嵌一份字体文件、少一条 @font-face。



  notice:
    'Source Han Sans CN (思源黑体) — Copyright © 2014 Adobe Systems Incorporated, ' +
    'Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0.html). ' +
    '本报告内嵌的是按实际用字裁剪后的子集（subset）。',
};

/** 报告里那张表：优衣库没有品牌列，这一列是标签 */
const tableColumns = [
  { head: '编号', w: 8, align: 'l', get: (r) => r.code },
  { head: '商品', w: 30, align: 'l', get: (r) => r.name, trunc: true },
  { head: '上市价', w: 8, align: 'r', get: (r) => `¥${r.origin_price}` },
  { head: '现价', w: 8, align: 'r', get: (r) => `¥${r.last_price}` },
  { head: '降幅', w: 7, align: 'r', get: (r) => `-${Math.round(r.rate * 100)}%` },
  { head: '省', w: 7, align: 'r', get: (r) => `¥${r.origin_price - r.last_price}` },
  {
    head: '标签',
    w: 16,
    align: 'l',
    get: (r) => (r.tags || []).filter((t) => TAGS[t] && t !== 'pickUp').map((t) => TAGS[t]).join('/'),
  },
];

/**
 * 「还剩什么尺码」——把接口给的在售**内部码**翻译成人看得懂的尺码。
 *
 * 两件事分开：
 *   ① 词表从接口拿（`withSideBar: 'Y'` 时侧边栏的「尺码」分组，实测 69 档 12 个家族）：
 *      SMA002=XS、CMA080=80cm、CMD070=W28/28英寸/28码、SHC225=36/225mm/22.5cm、SIZ999=均码…
 *      不写死在代码里：这是接口给的数据，新家族出现时不用改代码。
 *   ② 「还剩哪些」看商品的 `size` 数组（接口给的是**有货的码**，已核对：在售 [XS] /
 *      该款全部 [XS,S,M,L] 这种样本确实是有货的子集），`minSize4zhCN ~ maxSize4zhCN`
 *      是这个款一共几档。
 *
 * **「是不是都有」用「连续」判**：同一家族里，在售的码如果是一段连续的档位（中途不缺），
 * 就写 all；缺了档就把剩下的列出来。不拿 min~max 去比——那个范围串的写法跟词表并不一致
 * （裤子写 `160/70A ~ 190/120C`，词表里却是 `W28/28英寸/28码`），比不出可靠结果；
 * 而「连续＝不缺码」不依赖那个串，且不会误报（真缺了档就一定不连续）。
 */

/** 站点的商品名：只留斜线前面那截 */

/**
 * 词表里的显示名取一段，**尽量给出厘米**——'W28' 这种美制腰围码没人读得出来
 * （2026-09-30 用户要求「换成 xl 这种、或者 150cm 这种」）。
 *
 * 词表里每档是一串，比如 'W28/28英寸/28码'、'73cm/W29/29英寸/29码'、
 * '36/225mm/22.5cm'、'XS'、'AA65/65AA/AA70/70AA'。按这个顺序取：
 *   ① 串里明写了厘米（'73cm'、'22.5cm'）→ 用它；
 *   ② CMD 家族：**码里的数字就是厘米**。实测词表里带 cm 的 7 档（CMD073→73cm、
 *      CMD088→88cm…）全部等于码里数字，所以没写 cm 的那 12 档照着补（CMD070 → 70cm）。
 *      注意不能拿英寸去乘 2.54：官网自己的腰围是 3cm 一档的梯子（73/76/79/82/85/88/91），
 *      不是英寸换算（W32 写成 82cm，而 32 英寸 = 81.3cm）；
 *   ③ 按英寸给的（INS：码里数字就是英寸，实测 INS021 的 label 是 'W21/21英寸/21码'）
 *      → 乘 2.54 换成厘米（INS023 → 58cm，正对得上同款商品尺码范围里的「150/58A」）；
 *   ④ 其余家族第一段本来就是对的：字母码 'XS'、厘米码 '80cm'、袜码 '25-27cm'、
 *      鞋码走 ①、内衣 'AA65'、'均码'。
 */
const shortLabel = (label, code = '') => {
  const parts = String(label || '').split('/').map((t) => t.trim());
  const cm = parts.find((t) => /^\d+(?:\.\d+)?cm$/.test(t));
  if (cm) return cm;
  if (/^CMD\d{3}$/.test(code)) return `${Number(code.slice(3))}cm`;
  const inch = parts.find((t) => /^\d+(?:\.\d+)?英寸$/.test(t));
  if (inch) return `${Math.round(parseFloat(inch) * 2.54)}cm`;
  return parts[0] || '';
};

/** 抓尺码词表。侧边栏跟搜索条件无关（是整站的尺码体系），随便带一个条件就行。 */
async function fetchSizeVocab() {
  const json = await post({
    url: '/search.html?searchType=1',
    pageInfo: { page: 1, pageSize: 1, withSideBar: 'Y' },
    belongTo: 'pc',
    rank: 'overall',
    priceRange: { low: 0, high: 0 },
    color: [], size: [], season: [], material: [], sex: [],
    categoryFilter: {}, identity: [], insiteDescription: '', exist: [],
    searchFlag: true, description: '',
  });
  const seg = (json.resp?.[0] || []).find((s) => s?.name === '尺码');
  const groups = (seg?.item || []).filter((g) => Array.isArray(g) && g.every((x) => x?.sizeCode));
  const out = [];
  groups.forEach((g, grp) => {
    g.forEach((x, ord) => out.push({ code: x.sizeCode, label: x.sizeValue, grp, ord }));
  });
  return out;
}
/**
 * 抓分类词表。和 fetchSizeVocab 是**同一个接口、同一份响应**，只是读「品类」那一段。
 *
 * ⚠️ 顶层的 UNIQLOTOP 是营销桶（周周新品 / 旗舰店专享 / 组合优惠购买…），
 *    实测**每件商品都带它**，当筛选用等于没筛 —— 所以整支跳过（连同它的子树）。
 *    剩下 4 支是真分类：女装 1111WOMEN / 男装 1111MEN / 童装 1111KIDS / 婴幼儿 1111BABY，
 *    每件商品恰好命中其中之一（实测 5 件样本全中）。
 */
async function fetchCategoryVocab() {
  const json = await post({
    url: '/search.html?searchType=1',
    pageInfo: { page: 1, pageSize: 1, withSideBar: 'Y' },
    belongTo: 'pc',
    rank: 'overall',
    priceRange: { low: 0, high: 0 },
    color: [], size: [], season: [], material: [], sex: [],
    categoryFilter: {}, identity: [], insiteDescription: '', exist: [],
    searchFlag: true, description: '',
  });
  const seg = (json.resp?.[0] || []).find((s2) => s2?.name === '品类');
  const SKIP = new Set(['UNIQLOTOP']);
  const out = [];
  const walk = (items, parent, level) => {
    (items || []).forEach((it, i) => {
      if (!it?.categoryCode || SKIP.has(it.categoryCode)) return;   // 整支跳过
      out.push({ code: it.categoryCode, name: it.categoryName || '', parent, level, ord: i });
      walk(it.childs, it.categoryCode, level + 1);
    });
  };
  walk(seg?.item, '', 0);
  return out;
}

/** 取在售尺码码。库里存的是 JSON 文本，db.mjs 的 hydrate 会顺手解成数组（sizeCodes），
    两条路都认——适配器不该关心调用方有没有 hydrate 过 */
function codesOf(row) {
  if (Array.isArray(row.sizeCodes)) return row.sizeCodes;
  if (Array.isArray(row.size_codes)) return row.size_codes;
  try {
    const v = JSON.parse(row.size_codes || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
  /**
   * 这件商品还剩哪些尺码。
   *
   * ⚠️ 两道「别把话说满」的关卡，都是被真实事故逼出来的：
   *
   * ① **范围串要能读到**。原来只读数据库那种下划线写法 `size_range`，
   *    而报告构建时传进来的是驼峰 `sizeRange` —— 于是这道校验在报告那条路上
   *    **从来没生效过**。这是 2026-10-05「筛 XS 点进去没有 XS」的直接原因之一。
   *
   * ② **落在范围外的码要丢掉，不只是把 full 降级**。接口给的 `size` 是瞬时值，
   *    偶尔会自相矛盾：实测「廓形针织T恤/短袖」的范围是 S ~ XL，`size` 里却带着 XS。
   *    照抄进报告，用户就会筛到一个官网根本没有的码。
   *
   * 范围串认不出来（裤子的 `160/70A ~ 190/120C` 那种写法）就**原样保留** ——
   * 宁可不动，也不要凭猜乱丢码。
   */
  function sizeInfo(row, vocab) {
    const codes = codesOf(row);
    if (!codes.length || !vocab?.size) return null;

    // 把码本身也挂在条目上：shortLabel 要靠它判 CMD（码里数字是厘米）/ INS（码里数字是英寸）
    const entries = codes.map((c) => {
      const e = vocab.get(c);
      return e ? { ...e, code: c } : null;
    });
    // 词表里查不到的码：不猜（新家族出现而词表还没刷新时会走到这儿）
    if (entries.some((e) => !e)) return null;

    const grp = entries[0].grp;
    const sameFamily = entries.every((e) => e.grp === grp);

    // ── 关卡① + ②：先用范围串把范围外的码筛掉，再谈「还剩哪些」
    let kept = codes;
    {
      const labelOf = (code) => shortLabel(vocab.get(code)?.label, code);
      const fam = [...vocab.entries()]
        .filter(([, e]) => e.grp === grp)
        .map(([code, e]) => ({ code, ord: e.ord }));
      const idxOf = (text) => fam.find(({ code }) => labelOf(code).toLowerCase() === String(text).trim().toLowerCase());
      // 两种字段名都认：库里是 size_range，报告构建传进来的是 sizeRange
      const rangeText = row.size_range ?? row.sizeRange ?? '';
      const [lo, hi] = String(rangeText).split('~').map((t) => t.trim());
      const a = idxOf(lo);
      const b = idxOf(hi);
      if (a && b) {
        // **范围串可信就按它丢范围外的码 —— 包括 min==max 的退化情形**。
        // 2026-10-05 实测「抽褶背心」有 3 个颜色：接口的 `size` 数组是**各颜色合并的并集**
        // （7 个码），而 minSize=maxSize=M 是**主色只剩 M**。用户点进详情页落在主色上，
        // 根本看不到另外 6 个码。所以范围外的码（含退化时的「其余所有码」）直接丢掉，
        // 别让用户筛到一个官网没有的码。**宁可少报，也别多报。**
        // （上一版这里加了「退化判据」想保护这种 min==max 的情况，结果判反了：
        // 那种 min==max 不是垃圾值，是主色的真实库存。）
        const inRange = new Set(fam
          .filter(({ ord }) => ord >= Math.min(a.ord, b.ord) && ord <= Math.max(a.ord, b.ord))
          .map((x) => x.code));
        if (codes.some((c) => !inRange.has(c))) kept = codes.filter((c) => inRange.has(c));
      }
    }
    const keptEntries = entries.filter((e) => kept.includes(e.code));
    // 全被丢掉＝答不出来，卡片上不画这一行（不猜）
    if (!keptEntries.length) return null;

    const labels = keptEntries.slice().sort((a, b) => a.ord - b.ord).map((e) => shortLabel(e.label, e.code));

    // 「都有」＝同家族里在售的码连成一段（中途不缺档）。
    // 这是**保守判据**：只看在售的码彼此连不连续，不看该款到底有哪几档——
    // 因为范围串的写法和词表并不一致（裤子写 '160/70A ~ 190/120C'，词表里却是
    // 'W28/28英寸/28码'），拿它比会得出不可靠的结果。
    const ords = keptEntries.map((e) => e.ord).sort((a, b) => a - b);
    const full = sameFamily && ords[ords.length - 1] - ords[0] === ords.length - 1;

    return { full, labels, count: kept.length };
  }

export { sizeInfo };


export default {
  id: 'uniqlo',
  label: '优衣库',
  aliases: ['uniqlo', 'uniql', 'u'],
  imageSize: 561,
  sizeVariant,
  /** 这件商品还剩哪些尺码（见上面 sizeInfo 那段）。答不出来返回 null */
  sizeInfo,
  fonts: FONTS,
  tags: TAGS,
  tableColumns,
  statsExtra: [],

  /** 抓全站特价商品 → 规范形状的商品数组 */
  async sync({ onPage, onTagDone } = {}) {
    const all = [];
    for (const tag of SALE_TAGS) {
      const items = await fetchAllByTag(tag, {
        pageSize: 100,
        onPage: ({ page, have, total }) => onPage?.({ label: TAGS[tag], page, have, total }),
      });
      onTagDone?.({ label: TAGS[tag], count: items.length });
      all.push(...items);
    }
    // 顺带刷一次尺码词表（一次请求，与搜索条件无关）
    const sizeVocab = await fetchSizeVocab().catch(() => []);
    // 分类词表：同一个接口的另一段（也是每个站点一次请求）
    const categoryVocab = await fetchCategoryVocab().catch(() => []);
    const products = dedupe(all).filter((p) => p.minPrice > 0).map(toCanonical);
    /**
     * 把商品挂到分类上。
     *
     * ⚠️ 分类码用一张 Map 单独带着，**不依赖中间函数保留字段** —— dedupe / filter /
     *    toCanonical 任何一个换实现都可能把新字段丢掉，那样这里的映射会静悄悄地全空。
     *    Map 按 productCode 建，绕开这个问题。
     *
     * sports 存**主**顶层分类码（1111WOMEN 这种，稳定、可用于筛选）；
     * tags 存**子类**码（如 3wfleece），并且**男女同款**带到的其余顶层码也塞进去 —— 同一件在两个性别都能被筛到（用户 2026-10-06 要求）。
     * 对不上的码（接口那串里的营销标）直接丢掉。
     */
    const codesByProduct = new Map(all.map((p) => [p.productCode, p.categoryCodes || []]));
    const topCodes = new Set(categoryVocab.filter((c) => c.level === 0).map((c) => c.code));
    const subCodes = new Set(categoryVocab.filter((c) => c.level > 0).map((c) => c.code));
    let matched = 0;
    for (const p of products) {
      const codes = codesByProduct.get(p.productCode) || [];
      const tops = codes.filter((c) => topCodes.has(c));
      const primary = tops[0] || '';
      // 主码存 sports，其余顶层码（男女同款的另一个性别）也塞进 tags。
      // ⚠️ 不要覆盖掉 toCanonical 带过来的促销标签（time_doptimal / concessional_rate）——
      //    页面要靠它们区分「限时特优」，之前直接赋值把这两枚标签洗掉了。
      p.sports = primary;
      const categoryTags = codes.filter((c) => subCodes.has(c) || (topCodes.has(c) && c !== primary));
      p.tags = [...new Set([...(p.tags || []), ...categoryTags])];
      if (primary) matched++;
    }
    console.log('  认出顶层分类 ' + matched + '/' + products.length + ' 件');
    // 核实「可疑」商品：min==max（范围退化成一个码）却带着多个码，
    // 说明搜索接口的 size 数组在撒谎（它是 SKU 清单不是库存）。这类商品才值得
    // 花 2 个请求去问详情页的真实库存。
    const vocabMap = new Map(sizeVocab.map((e) => [e.code, e]));
    // ⚠️ 2026-10-05：改成**全量核实**。原先只核实「min==max 且多个码」这一种可疑形状，
    // 结果漏掉了别的虚报形状 —— 用户报的 Bra短背心（482201 / u0000000074334）就是：
    // 搜索接口说它有 S，官网库存其实**一个码都没有**，而它的 size_range 是**空的**
    //（不是 min==max），压根没进核实名单。抽查 6 件错了 2 件，错误率约 1/3 ——
    // 便宜的启发式救不了，只能每件都问。失败（超时/被挡/映射不出）就保留搜索数据。
    const targets = products.filter((p) => (p.sizeCodes || []).length);
    await mapLimit(targets, 6, async (p) => {
      const codes = await exactStockCodes(p.productCode, p.sizeCodes || [], vocabMap);
      if (codes !== null) { p.sizeCodes = codes; p.sizeRange = ''; }
    });
    return {
      fetched: all.length,
      products,
      sizeVocab,
    categoryVocab,
    };
  },

  /** 按吊牌编号精确查一件商品（编号在优衣库吊牌/商品页价格下方） */
  async findByCode(code) {
    const { products } = await search({ description: String(code), pageSize: 5 });
    const hit = products.find((p) => p.code === String(code)) || products[0] || null;
    return hit ? toCanonical(hit) : null;
  },

  /** 从用户输入（可能是编号、也可能直接贴了商品页地址）里抠出编号 */
  parseCode: (input) => String(input ?? '').match(/(\d{6})/)?.[1] || String(input ?? ''),

  copy: {
    syncTitle: '抓取优衣库特价商品…',
    // CLI 的 --sort 提示文案（cmdList 与 help 都在读它）
    sortHint: 'rate|saving|newest',
    dropped: '这次又降价的商品',
    permanent: '官方永久降价（原价下调，比限时特优更值得出手）',
    added: '本次新出现的特价商品（可能是刚降价，也可能之前就没抓全）',
    addedLimit: 25,
    addedWord: '新上架',
    permanentWord: '官方永久降价',
    raisedWord: '涨回原价',
    trackUsage: '编号在优衣库商品页价格下方或吊牌上',
    // 手动 track 的商品会按第一个命中的标签解释「这是什么性质的降价」
    trackTags: [
      { tag: 'concessional_rate', text: '超值精选（清仓，会继续降，但容易断码）' },
      { tag: 'time_doptimal', text: '限时特优（下周可能涨回原价）' },
    ],
    tagHint: 'time_doptimal|concessional_rate',
    sourceNote: '数据源：uniqlo.cn 公开搜索接口。价格以结账页为准。',
  },

  /**
   * 报告的文案与开关（`docs/REPORT-CONTRACT.md` 第三节那份 meta）。
   * 这里出现的中文都是**会随站点变**的那些 —— 页面结构不变、字样和开关变。
   */
  report: {
    label: '优衣库',
    pageTitle: '优衣库捡漏榜',
    currency: { sym: '¥', zero: '¥ 0' },
    imageAspect: '3/4',
    // 网格每列的最小宽度：258px 在 1440 的版心下正好排 5 列（这份一直是 5 列）
    cardMin: '258px',
    searchPlaceholder: '搜商品名或吊牌编号',
    searchLabel: '名称或编号',
    // 两个旧报告里的收藏/隐藏存在这两个前缀下（uniql.picks 等），沿用即可原样保留
    storagePrefix: 'uniql',
    showRecorded: false,

    features: {
      stickerTags: false,
      brandMark: false,
      priceOffBadge: false,
      dealBarNumber: true, // 卡片横条尾部的红色降幅数字
      cardChips: false,
      trackChip: false,
    },

    filters: [
      { key: 'all', label: '全部' },
      { key: 'time_doptimal', label: '限时特优', tone: 'red' },
      { key: 'concessional_rate', label: '永久降价' },
    ],
    limitedPeriodLabel: '活动时间',

    tagLabels: TAGS,
    chipTags: [], // 促销类型靠页签筛，卡片上不再一件一件挂标签


  },
};
