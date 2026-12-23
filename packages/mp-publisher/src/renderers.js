/**
 * 云端零依赖排版与视觉渲染器（适配 Cloudflare Workers 边缘运行环境）
 * - formatWechatHtml: 结构化长文 -> 微信公众号手机端 inline-CSS HTML（支持 P0 inline_images 占位符）
 * - buildInlineImageCardHtml: 暖米人文质感带图注正文图片卡片
 * - renderCoverSvg: 1175x500 (2.35:1) 暖米人文质感封面 SVG
 * - renderCardSvg: 1242x1660 (3:4, 112px 边距) 小绿书/小红书图卡 SVG（支持 [[词]] 色块与 {{词}} 弧线）
 */

export function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildInlineImageCardHtml(mmbizUrl, caption = "") {
  const safeUrl = escapeHtml(mmbizUrl);
  const safeCap = escapeHtml(caption || "");
  const capHtml = safeCap
    ? `<p style="margin:8px 0 0 0;font-size:13px;line-height:1.5;color:#7A746C;text-align:center;letter-spacing:0.04em;">▲ ${safeCap}</p>`
    : "";
  return (
    `<section style="margin:22px 0;padding:12px;background-color:#FAF6F0;border:1px solid #EAE0D2;border-radius:10px;">` +
    `<img src="${safeUrl}" style="display:block;width:100%;height:auto;border-radius:6px;" />` +
    `${capHtml}</section>`
  );
}

export function normalizeInlineImages(inlineImages = []) {
  if (!Array.isArray(inlineImages)) return [];
  return inlineImages
    .filter((item) => item && typeof item === "object")
    .map((item, idx) => ({
      idx,
      after_section: Number.isFinite(Number(item.after_section)) ? Number(item.after_section) : idx,
      prompt: String(item.prompt || ""),
      caption: String(item.caption || ""),
      image_url: String(item.image_url || ""),
    }));
}

export function formatWechatHtml({
  digest = "",
  brand = "My Publication · 独立观察",
  accent = "#7F5B3A",
  sections = [],
  inline_images = [],
  finance = false,
}) {
  // 署名去重：若正文最后一个段落就是署名行（或以署名行结尾），去掉它，
  // 因为页脚会统一添加署名，避免文末出现两次。
  sections = (sections || []).map((s) => ({ ...s, paragraphs: [...(s.paragraphs || [])] }));
  for (let si = sections.length - 1; si >= 0; si--) {
    const paras = sections[si].paragraphs;
    let changed = true;
    while (changed && paras.length) {
      changed = false;
      const lastIdx = paras.length - 1;
      const lastText = String(paras[lastIdx] || "").trim();
      if (lastText === brand) {
        paras.pop();
        changed = true;
      } else if (lastText.endsWith("\n" + brand)) {
        paras[lastIdx] = lastText.slice(0, lastText.length - brand.length).trimEnd();
        changed = true;
      }
    }
    if (paras.length || sections[si].heading) break;
  }
  sections = sections.filter((s) => (s.paragraphs && s.paragraphs.length) || s.heading);
  const normalizedImages = normalizeInlineImages(inline_images);
  const inlineMap = new Map();
  for (const img of normalizedImages) {
    if (!inlineMap.has(img.after_section)) inlineMap.set(img.after_section, []);
    inlineMap.get(img.after_section).push(img);
  }

  const parts = [];
  parts.push(
    `<section style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:16px;line-height:1.82;color:#2c2c2c;letter-spacing:0.03em;padding:4px 2px;">`
  );

  if (digest) {
    parts.push(
      `<section style="margin:0 0 24px 0;padding:14px 16px;background-color:#f8f5ef;border-left:3px solid ${escapeHtml(accent)};border-radius:4px;font-size:14px;line-height:1.7;color:#5c554c;">` +
        `<span style="font-weight:700;color:${escapeHtml(accent)};">导读｜</span>${escapeHtml(digest)}</section>`
    );
  }

  const renderedIdx = new Set();
  sections.forEach((sec, sIdx) => {
    const heading = sec.heading || "";
    const paragraphs = Array.isArray(sec.paragraphs) ? sec.paragraphs : [];
    if (heading) {
      parts.push(
        `<h2 style="margin:30px 0 16px 0;padding-left:11px;border-left:4px solid ${escapeHtml(accent)};font-size:17px;font-weight:700;line-height:1.45;color:#1f2933;">${escapeHtml(heading)}</h2>`
      );
    }
    for (const p of paragraphs) {
      parts.push(`<p style="margin:0 0 18px 0;text-align:justify;">${escapeHtml(p)}</p>`);
    }
    const attached = inlineMap.get(sIdx) || [];
    for (const img of attached) {
      renderedIdx.add(img.idx);
      parts.push(`<!-- INLINE_IMAGE_${img.idx} caption="${escapeHtml(img.caption)}" -->`);
    }
  });

  // 若有 after_section 超出章节长度的配图，安全附于文末之前不丢失
  for (const img of normalizedImages) {
    if (!renderedIdx.has(img.idx)) {
      parts.push(`<!-- INLINE_IMAGE_${img.idx} caption="${escapeHtml(img.caption)}" -->`);
    }
  }

  const disclaimer = finance
    ? `<p style="margin:0;">声明：本文基于公开披露数据与独立分析撰写，仅供信息交流与思考参考，不构成任何投资或交易建议。</p>`
    : "";
  parts.push(
    `<section style="margin-top:32px;padding-top:16px;border-top:1px solid #e8e1d5;font-size:13px;line-height:1.7;color:#8c847a;">` +
      `<p style="margin:0 0 6px 0;"><strong style="color:${escapeHtml(accent)};">${escapeHtml(brand)}</strong></p>` +
      disclaimer +
      `</section></section>`
  );

  return parts.join("");
}

function wrapChars(text = "", maxCharsPerLine = 16) {
  const out = [];
  for (const rawLine of String(text).split("\n")) {
    let cur = "";
    let count = 0;
    for (const ch of rawLine) {
      const w = /[\x00-\x7f]/.test(ch) ? 0.55 : 1;
      if (count + w > maxCharsPerLine && cur) {
        out.push(cur);
        cur = ch;
        count = w;
      } else {
        cur += ch;
        count += w;
      }
    }
    if (cur || rawLine === "") out.push(cur);
  }
  return out;
}

export function renderCoverSvg({
  brand = "My Publication · 独立观察",
  date = "",
  label = "深度观察",
  title = "",
  subtitle = "",
  accent = "#7F5B3A",
}) {
  const titleLines = wrapChars(title, 15).slice(0, 2);
  const subLines = wrapChars(subtitle, 34).slice(0, 2);
  const titleSvg = titleLines
    .map(
      (ln, idx) =>
        `<text x="104" y="${282 + idx * 60}" font-family="'Noto Serif SC','Songti SC',serif" font-size="46" font-weight="700" fill="#1E2A38">${escapeHtml(ln)}</text>`
    )
    .join("");
  const subStartY = titleLines.length > 1 ? 394 : 368;
  const subSvg = subLines
    .map(
      (ln, idx) =>
        `<text x="104" y="${subStartY + idx * 32}" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="22" fill="#54606C">${escapeHtml(ln)}</text>`
    )
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1175" height="500" viewBox="0 0 1175 500">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#F1EDE3"/>
      <stop offset="100%" stop-color="#E7E1D5"/>
    </linearGradient>
  </defs>
  <rect width="1175" height="500" fill="url(#bg)"/>
  <circle cx="1005" cy="125" r="290" fill="${escapeHtml(accent)}" opacity="0.06"/>
  <circle cx="1005" cy="125" r="205" fill="${escapeHtml(accent)}" opacity="0.08"/>
  <circle cx="1005" cy="125" r="120" fill="${escapeHtml(accent)}" opacity="0.11"/>
  <rect x="24" y="24" width="1127" height="452" rx="18" fill="none" stroke="#5E4C38" stroke-opacity="0.26" stroke-width="2"/>
  <line x1="56" y1="54" x2="1119" y2="54" stroke="${escapeHtml(accent)}" stroke-opacity="0.24" stroke-width="1"/>
  <rect x="56" y="70" width="248" height="42" rx="21" fill="#FAF6EF" stroke="${escapeHtml(accent)}" stroke-opacity="0.35"/>
  <circle cx="79" cy="91" r="5" fill="${escapeHtml(accent)}"/>
  <text x="96" y="98" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="20" font-weight="700" fill="#243446">${escapeHtml(brand)}</text>
  <text x="1117" y="98" text-anchor="end" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="19" fill="#243446" opacity="0.65">${escapeHtml(date)}</text>
  <rect x="56" y="150" width="989" height="304" rx="20" fill="#FBF8F2" stroke="${escapeHtml(accent)}" stroke-opacity="0.26"/>
  <rect x="80" y="178" width="6" height="248" rx="3" fill="${escapeHtml(accent)}"/>
  <rect x="104" y="176" width="210" height="36" rx="18" fill="${escapeHtml(accent)}" fill-opacity="0.12" stroke="${escapeHtml(accent)}" stroke-opacity="0.35"/>
  <text x="122" y="200" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="18" font-weight="700" fill="${escapeHtml(accent)}">${escapeHtml(label)}</text>
  ${titleSvg}
  ${subSvg}
</svg>`;
}

function stripMarkers(s = "") {
  return String(s).replace(/\[\[|\]\]|\{\{|\}\}/g, "");
}

export function renderCardSvg(card, index, total, brandFooter = "冬者岁之余 · My Publication · 三余") {
  const isCover = index === 1;
  const tag = card.tag || "观察";
  const cleanTitle = stripMarkers(card.title || "");
  const cleanBody = stripMarkers(isCover ? card.hook || card.body || "" : card.body || "");
  const note = stripMarkers(isCover ? card.sub || "" : card.note || "");

  const titleLines = wrapChars(cleanTitle, isCover ? 11 : 15).slice(0, 3);
  const bodyLines = wrapChars(cleanBody, 17).slice(0, 6);

  const titleY0 = isCover ? 330 : 410;
  const titleStep = isCover ? 106 : 80;
  const titleFontSize = isCover ? 74 : 54;

  const titleSvg = titleLines
    .map(
      (ln, i) =>
        `<text x="112" y="${titleY0 + i * titleStep}" font-family="'Noto Serif SC','Songti SC',serif" font-size="${titleFontSize}" font-weight="700" fill="#2C2C2C">${escapeHtml(ln)}</text>`
    )
    .join("");

  const ruleY = titleY0 + (titleLines.length - 1) * titleStep + 46;
  const boxY = ruleY + 64;
  const boxH = Math.max(300, bodyLines.length * 80 + 112);

  const bodySvg = bodyLines
    .map(
      (ln, i) =>
        `<text x="168" y="${boxY + 94 + i * 80}" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="44" fill="#2C2C2C">${escapeHtml(ln)}</text>`
    )
    .join("");

  const noteSvg = note
    ? `<rect x="112" y="${boxY + boxH + 54}" width="8" height="40" rx="4" fill="#E07A2F"/>
       <text x="138" y="${boxY + boxH + 86}" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="34" fill="#7A746C">${escapeHtml(note)}</text>`
    : "";

  const idxBadge = !isCover
    ? `<text x="112" y="308" font-family="'Noto Serif SC',serif" font-size="94" font-weight="700" fill="#E07A2F" opacity="0.26">0${index}</text>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1242" height="1660" viewBox="0 0 1242 1660">
  <rect width="1242" height="1660" fill="#F7F2EB"/>
  <circle cx="1160" cy="80" r="220" fill="#E07A2F" opacity="0.07"/>
  <circle cx="30" cy="1540" r="200" fill="#7F5B3A" opacity="0.05"/>
  <text x="112" y="140" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="28" fill="#7A746C">My Publication · 三余</text>
  <rect x="970" y="102" width="160" height="54" rx="27" fill="${isCover ? "#E07A2F" : "#F5E2D0"}" stroke="#E07A2F" stroke-opacity="${isCover ? "1" : "0.45"}" stroke-width="2"/>
  <text x="1050" y="138" text-anchor="middle" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="26" font-weight="700" fill="${isCover ? "#FFFFFF" : "#E07A2F"}">${escapeHtml(tag)}</text>
  <line x1="112" y1="188" x2="1130" y2="188" stroke="#E8DFD2" stroke-width="2"/>
  ${idxBadge}
  ${titleSvg}
  <rect x="112" y="${ruleY}" width="${isCover ? 156 : 112}" height="${isCover ? 12 : 9}" rx="6" fill="#E07A2F"/>
  <rect x="112" y="${boxY}" width="1018" height="${boxH}" rx="28" fill="#FCF9F3" stroke="#E8DFD2" stroke-width="3"/>
  ${bodySvg}
  ${noteSvg}
  <line x1="112" y1="1484" x2="1130" y2="1484" stroke="#E8DFD2" stroke-width="2"/>
  <text x="112" y="1534" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="26" fill="#7A746C">${escapeHtml(brandFooter)}</text>
  <text x="1130" y="1534" text-anchor="end" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-size="26" fill="#7A746C">0${index} / 0${total}</text>
</svg>`;
}

// 仅统计正文中的中日韩统一表意文字基础区汉字，不影响原有字数守卫。
export function countHanzi(text) {
  return (text.match(/[\u4e00-\u9fff]/g) || []).length;
}
