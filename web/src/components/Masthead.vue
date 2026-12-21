<script setup>
/**
 * 报头只有一行站点信息：不占首屏，紧跟其后的就是筛选页签。
 *
 * 这一行里的每个词都来自 `META`，组件里没有一处站点判断：
 *
 *   左上角那格       **固定写 GoodPrices**（2026-10-01 起）：它是这个站的名字，
 *                      所有页面都一样，点它回首页（/ → 优衣库）。
 *                      `META.label`（优衣库）仍然在 payload 里，只是报头不用它了。
 *   META.links         行尾那组入口（数组）：另一家的报告。核心拼好；
 *                      没配就是空数组，一个都不渲染。
 *   META.showRecorded  是否显示「共记录 N 件」
 *
 * 「抓取于 2026/9/30 21:37」那一格 2026-10-01 删了：页面上多一行时间对「这件要不要买」
 * 没有帮助，而且每天都在变、看着像过期提示。数据层照记（`payload.generatedAt`）。
 *
 * `recorded` 是数据库里的累计记录数，不是这一期榜上的条数。
 *
 * 2026-10-06 从 React 翻成 Vue，两处值得记：
 *   · `useRef` + `useEffect(..., [])` → `ref` + `onMounted` / `onBeforeUnmount`。
 *     ResizeObserver 那段一字未改，只是挂载与卸载的钩子换了名字。
 *   · `ref="navRef"` 在 Vue 3.5+ 的 script setup 里，**变量名就是模板 ref 的名字**，
 *     不用再写 `ref={navRef}`。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { driver } from 'driver.js';
import 'driver.js/dist/driver.css';
import { num } from '../lib/format.js';
import { META } from '../lib/site.js';
/**
 * 「我的」那一格里的一排像素小人（2026-10-06 用户给的 11 张 40×40 图，
 * 已清掉网格和背景）。每张都只有几百字节 —— Vite 对 4KB 以内的资源直接转成
 * data URI，所以报告仍是单文件、一个请求都不多。
 * 用 glob 而不是写 11 行 import：文件名是 pal-01…pal-11，glob 天然按名排序。
 */
const palIcons = Object.entries(
  import.meta.glob('../assets/pal-*.png', { eager: true, import: 'default' })
)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, url]) => url);

/**
 * 每次打开**随机拿一个**（2026-10-06 用户先要两个、后改成一个：「每次随机从里面取一个」）。
 *
 * 随机发生在浏览器里（报告是静态页、Vue 在客户端渲染），所以每个访客、每次刷新
 * 抽到的组合都不一样。
 *
 * ⚠️ 用 Fisher–Yates，不要写成 sort(() => Math.random() - 0.5)：
 *    那个看着像打乱，实际每种排列的概率并不相等（引擎不同结果还不同）。
 *    这里只有 11 个元素，写正规的也就几行。
 */
const shuffled = [...palIcons];
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
// 只取一个（2026-10-06 用户：「每次随机从里面取一个，后面加上我的两个字」）
const shownPal = shuffled[0];

/** 点站名 = 展开/收起分类菜单（不再是回首页） */
const emit = defineEmits(['categories']);

const props = defineProps({
  recorded: { type: Number, default: 0 },
  /** 往下滚时收上去（判断在 App.vue，和工具条共用一份，保证同步） */
  hidden: { type: Boolean, default: false },
  /** 点「我的」：切到那块视图（没给就不渲染这一条） */
  onMine: { type: Function, default: null },
  /** 现在是不是在「我的」那块（决定右边那条是「我的」还是「优衣库」） */
  mineOpen: { type: Boolean, default: false },
  /** 站名下面的分类菜单是不是开着（决定站名要不要标成"已展开"） */
  catsOpen: { type: Boolean, default: false },
});

// 报头自己量高度，写成 --nav-h：下面那条工具条也是粘性的，它的 top 得正好接在报头下沿。
// 写死一个数会在窄屏/字体不同时错位，所以交给 ResizeObserver 一直盯着。
const navRef = ref(null);
let ro = null;

function measure() {
  const el = navRef.value;
  if (!el) return;
  document.documentElement.style.setProperty('--nav-h', Math.ceil(el.getBoundingClientRect().height) + 'px');
}

/**
 * 新人引导：分类菜单藏在 GoodPrices logo 后面，第一次来的人不知道要点它。
 * 用 driver.js 把页面其余部分压暗，只照亮左上角的 logo。
 * 两步：
 *   1. 「点 logo 可分类」→ 点「我知豆啦」后展开分类菜单；
 *   2. 停 1.5 秒后再提示「再点一次 logo 可折叠分类」→ 点 logo 或「我知豆啦」收起菜单。
 * 只出现一次（localStorage 记住）；点 logo、点按钮或点遮罩都算看过了。
 */
const HINT_KEY = `${META.storagePrefix}.catsHintSeen`;
let catTour = null;
let step2Timer = 0;
let spotlightAnim = 0;
let tapHint = null;

function markCatHintSeen() {
  try { localStorage.setItem(HINT_KEY, '1'); } catch { /* 存不下就算了 */ }
}

function clearTapHint() {
  tapHint?.remove();
  tapHint = null;
}

/** 亮区展开前的点击提示：一枚地图针落在 logo 上点一下，配一圈红色扩散环。 */
function showTapHint(x, y) {
  clearTapHint();
  const el = document.createElement('div');
  el.className = 'gp-tour-tap';
  el.setAttribute('aria-hidden', 'true');
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  const ring = document.createElement('span');
  ring.className = 'gp-tour-tap__ring';
  const ns = 'http://www.w3.org/2000/svg';
  const pin = document.createElementNS(ns, 'svg');
  pin.setAttribute('class', 'gp-tour-tap__pin');
  pin.setAttribute('viewBox', '0 0 24 24');
  pin.setAttribute('aria-hidden', 'true');
  const body = document.createElementNS(ns, 'path');
  body.setAttribute('d', 'M12 2.5C7.86 2.5 4.5 5.86 4.5 10c0 5.2 7.5 11.5 7.5 11.5S19.5 15.2 19.5 10c0-4.14-3.36-7.5-7.5-7.5Z');
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('cx', '12');
  dot.setAttribute('cy', '10');
  dot.setAttribute('r', '2.7');
  pin.append(body, dot);
  pin.addEventListener('animationend', () => {
    if (tapHint === el) clearTapHint();
  });
  el.append(ring, pin);
  document.body.appendChild(el);
  tapHint = el;
}

/**
 * 第一次点「我知豆啦」后，先把压暗层的镂空（亮区）从 logo 四周平滑扩到全屏，
 * 让页面整体亮起来，动画结束后再展开分类菜单 —— 比压暗层瞬间消失更顺。
 */
function expandSpotlightThen(done) {
  const overlay = document.querySelector('.driver-overlay');
  const path = overlay?.querySelector('path');
  const logo = navRef.value?.querySelector('.masthead__home');
  const reduce = typeof matchMedia === 'function'
    && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!overlay || !path || !logo || reduce) { done(); return; }

  const popover = document.querySelector('.driver-popover.gp-tour');
  if (popover) {
    popover.style.transition = 'opacity 180ms ease, transform 180ms ease';
    popover.style.opacity = '0';
    popover.style.transform = 'translateY(-4px)';
    popover.style.pointerEvents = 'none';
  }

  const W = window.innerWidth;
  const H = window.innerHeight;
  const rect = logo.getBoundingClientRect();
  const pad = 6;
  const from = {
    x: rect.left - pad,
    y: rect.top - pad,
    w: rect.width + pad * 2,
    h: rect.height + pad * 2,
  };
  // 终点略大于视口，保证压暗层完全退场，不留一圈细线
  const to = { x: -20, y: -20, w: W + 40, h: H + 40 };
  const duration = 420;
  const lift = 420;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const id = ++spotlightAnim;
  path.style.pointerEvents = 'none';

  // 先落在 logo 上点一下，再开始展开亮区
  showTapHint(rect.left + rect.width * 0.55, rect.top + rect.height * 0.55);

  const frameLoop = () => {
    const start = performance.now();
    const frame = (now) => {
      if (id !== spotlightAnim) return;
      const t = Math.min(1, (now - start) / duration);
      const k = ease(t);
      const x = from.x + (to.x - from.x) * k;
      const y = from.y + (to.y - from.y) * k;
      const w = from.w + (to.w - from.w) * k;
      const h = from.h + (to.h - from.h) * k;
      path.setAttribute('d', `M${W},0L0,0L0,${H}L${W},${H}L${W},0Z M${x},${y}h${w}v${h}h${-w}z`);
      if (t < 1) requestAnimationFrame(frame);
      else done();
    };
    requestAnimationFrame(frame);
  };
  window.setTimeout(frameLoop, lift);
}

function makeTour(description, { onDone, onDestroyed }) {
  return driver({
    animate: true,
    allowClose: true,
    overlayColor: '#000f17',
    overlayOpacity: 0.78,
    overlayClickBehavior: 'close',
    stagePadding: 6,
    stageRadius: 0,
    popoverClass: 'gp-tour',
    showButtons: ['next'],
    doneBtnText: '我知豆啦',
    steps: [
      {
        element: '.masthead__home',
        popover: {
          description,
          side: 'bottom',
          align: 'start',
        },
      },
    ],
    onDoneClick: onDone,
    onDestroyed,
  });
}

function startCatTour() {
  let proceedingToStep2 = false;
  catTour = makeTour('点 logo 可分类', {
    onDone: () => {
      expandSpotlightThen(() => {
        if (!catTour) return;
        proceedingToStep2 = true;
        catTour.destroy();
        if (!props.catsOpen) emit('categories');
        clearTimeout(step2Timer);
        step2Timer = window.setTimeout(() => {
          step2Timer = 0;
          if (!props.catsOpen) { markCatHintSeen(); return; }
          startCollapseTour();
        }, 1500);
      });
    },
    onDestroyed: () => {
      catTour = null;
      if (!proceedingToStep2) markCatHintSeen();
    },
  });
  catTour.drive();
}

/** 第二次点「我知豆啦」时，也在 logo 上演示一次地图针点击，再收起分类。 */
function clickLogoHintThen(done) {
  const logo = navRef.value?.querySelector('.masthead__home');
  const reduce = typeof matchMedia === 'function'
    && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!logo || reduce) { done(); return; }

  const popover = document.querySelector('.driver-popover.gp-tour');
  if (popover) {
    popover.style.transition = 'opacity 180ms ease, transform 180ms ease';
    popover.style.opacity = '0';
    popover.style.transform = 'translateY(-4px)';
    popover.style.pointerEvents = 'none';
  }

  const rect = logo.getBoundingClientRect();
  showTapHint(rect.left + rect.width * 0.55, rect.top + rect.height * 0.55);
  const id = ++spotlightAnim;
  // 等鼠标按下、回弹完成（约 0.6 秒）后再收起分类
  window.setTimeout(() => {
    if (id !== spotlightAnim) return;
    done();
  }, 600);
}

function startCollapseTour() {
  catTour = makeTour('再点一次 logo 可折叠分类', {
    onDone: () => {
      clickLogoHintThen(() => {
        if (!catTour) return;
        catTour.destroy();
        if (props.catsOpen) emit('categories');
      });
    },
    onDestroyed: () => {
      catTour = null;
      markCatHintSeen();
    },
  });
  catTour.drive();
}

function clickHome() {
  spotlightAnim++;
  clearTapHint();
  clearTimeout(step2Timer);
  step2Timer = 0;
  if (catTour) catTour.destroy();
  else markCatHintSeen();
  emit('categories');
}

onMounted(() => {
  let seen = false;
  try { seen = Boolean(localStorage.getItem(HINT_KEY)); } catch { seen = false; }
  if (!seen) requestAnimationFrame(() => startCatTour());
  measure();
  ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  ro?.observe(navRef.value);
  window.addEventListener('resize', measure);
});

onBeforeUnmount(() => {
  spotlightAnim++;
  clearTapHint();
  clearTimeout(step2Timer);
  if (catTour) catTour.destroy();
  ro?.disconnect();
  window.removeEventListener('resize', measure);
});

// 行尾那组入口：另一家的报告（核心拼好的数组，见 report.mjs 的 buildPayload）。
// 老的 meta.crossLink 还兼容着——万一有旧 payload 进来，别把入口弄没了。
const links = META.links?.length ? META.links : META.crossLink ? [META.crossLink] : [];
</script>

<template>
  <header ref="navRef" class="masthead" :class="{ 'masthead--up': props.hidden }">
    <div class="wrap">
      <div class="masthead__eyebrow">
        <!-- 站名**中间**那格：Good[小人]Prices（2026-10-06 用户：
             「图片放在 good 和 prices 中间，和文字几乎不要有间距」）。
             更早这里放的是 9×9 的方块点阵，先是挪到站名前面，现在挪进站名里。
             ⚠️ Alt+「Good」「Prices」和 img 之间**不能有换行/空格**，
                否则模板会渲染出一个空白，那就有缝了。
             ⚠️ 它是装饰，alt=""；站名本身（GoodPrices）才是可读的文字。 -->
        <button class="masthead__text masthead__home" type="button" :class="{ 'is-open': props.catsOpen }" title="按分类看（点这里展开）" :aria-expanded="props.catsOpen ? 'true' : 'false'" @click="clickHome">Good<img class="masthead__pal" :src="shownPal" alt="" />Prices</button>
        <span v-if="META.showRecorded" class="label">共记录 {{ num(props.recorded) }} 件</span>

        <!-- 行尾固定那一条，**跟着视图换**（用户 2026-10-06）：
              在榜单上 →「我的」（进收藏 / 转移码 / 许愿）；
              进了「我的」→「优衣库」（回榜单）。
            于是在「我的」里，导航栏是「左 GoodPrices，右 优衣库」。 -->
        <a v-if="props.mineOpen" class="masthead__text masthead__cross" href="./">优衣库</a>
        <!-- 2026-10-06 用户：「我希望用这个替换导航栏中的我的两个字」——
             换成一张 40×40 的像素小人（图由用户提供，已清掉网格和背景）。
             40×40 只有 721 字节，走 Vite 的 4KB 内联阈值 → 直接变成 data URI，
             报告仍是单文件、不多一个请求。
             ⚠️ 文字没了，所以补了 aria-label="我的"：
             否则读屏器念到这个按钮只会说"按钮"。
             （隔壁「优衣库」那条按用户要求**保持文字**，没动。） -->
        <button
          v-else-if="props.onMine"
          class="masthead__text masthead__cross"
          type="button"
          @click="props.onMine()"
        >
          我的
        </button>

        <!-- 行尾那组入口：另一家的报告（靠 margin-left: auto 顶到行尾） -->
        <a
          v-for="l in links"
          :key="l.href"
          class="masthead__text masthead__cross"
          :href="l.href"
          target="_blank"
          rel="noreferrer"
          :title="l.title"
        >
          {{ l.label }}
        </a>
      </div>
    </div>
  </header>
</template>
