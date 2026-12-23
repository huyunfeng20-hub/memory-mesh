/**
 * My Publication · 内容生产技能库（支持 Cloudflare KV 热更新，一处迭代、全端即时生效）
 */

export const DEFAULT_SKILLS = {
  longform: {
    uri: "skill://jiangwei/longform-v2",
    version: "v2.1-builtin",
    name: "My Publication · 微信公众号长文 v2 生产规范",
    description: "涵盖署名、字数、标题、算账逻辑、黄金前三句、反方视角、去AI语感铁律与微信HTML排版标准。",
    content: `# My Publication · 微信公众号长文 v2 生产规范

## 0. 强制前置检查（任何 Agent 开工前必做）
- 必须先调用 \`preflight_check_whitelist\` 校验当前网络出口 IP 白名单。若未通过，系统会自动经 Resend 发邮件通知管理员 Gmail，当前 Agent 应暂停直推或仅写入 KV 队列等待白名单放行。

## 1. 定位与署名
- 公众号定位：拒绝空洞早报拼盘与宏大叙事，坚持“算账逻辑”，将宏观、楼市、科技、社群事件降维换算为普通人或一线操盘者的切肤账本。
- 封面与文末署名：**My Publication · 独立观察**
- 微信接口 author 字段（受微信 8 字/16 字节硬限制）：**My Publication**

## 2. 篇幅与标题
- 常规单点稿：**1800–2400 汉字**；深度机制/热点拆解稿：**2400–3200 汉字**。
- 标题风格：支持「事实反差型新闻句式」，内部上限 **26 字**（微信接口上限 64 字），禁止空洞标题党。

## 3. 结构与论证铁律
- **黄金前三句锚定**：开篇 50 字内用「具体冲突/动作现场 + 反常数字或物件」直接挂钩远方事件与日常痛点。
- **算账逻辑**：把抽象政策、利率、股价、物业费折算成具体金额、月供差、时间成本或概率。
- **边界条件与反方视角**：必须专设反方视角/边界条件段落，禁止单边极端情绪。
- **具名溯源**：所有外部数据与引文须具名机构/作者及年份，严禁编造数据或时间穿越。
- **自然争议切口**：在真实传导链条中自然留出 1–2 个供读者评论讨论的现实选择题。

## 4. 去 AI 语感红线
- 严禁“不是……而是……”、“总而言之”、“值得注意的是”、“系统会晃”等机械套话。
- 全篇以冷峻短句和具象小数位数据推进，引号密度控制在每 300 字 ≤ 2 对。
- 严禁残留 Markdown 一级标题 \`# \`、frontmatter 字段、生图 Prompt 或模型名。

## 5. 视觉规范
- 封面图：\`1175×500\`（2.35:1）暖米人文质感，**绝对无人物/人脸/手部**（可调用 \`generate_image_ai\` 走硅基流动或内置免费 Pollinations Flux，或调用 \`render_cover_svg\`）。
- 正文排版：通过本 MCP 的 \`format_wechat_html\` 工具生成手机端高可读性 inline-CSS HTML。`,
  },

  xiaolvshu: {
    uri: "skill://jiangwei/xiaolvshu-v2",
    version: "v2.1-builtin",
    name: "My Publication · 三余 小绿书（微信图片消息）v2 规范",
    description: "社群/城市/人生三域异托邦思考，5张 1242x1660 图卡、112px 版心、单卡≤55字。",
    content: `# My Publication · 三余 小绿书 v2 生产规范

## 0. 强制前置检查
- 开工前必须先调用 \`preflight_check_whitelist\` 校验白名单状态。

## 1. 题材与署名红线
- 署名：卡片页脚与配文落款统一为 **My Publication · 三余**。
- 题材红线：**严格只做「社群 / 城市 / 人生」三域异托邦思考**，严禁把长文拆成早报摘要卡。

## 2. 卡片规格
- 数量：每组固定 **5–6 张**（P1 为封面钩子卡，P2–P4 为逐层递进观点卡，P5 为收束与互动卡）。
- 画布尺寸：**1242×1660**（3:4 竖版），版心边距严格锁定 **112px**。
- 配色与高亮：暖米宣纸底 \`#F7F2EB\` + 深暖灰正文 \`#2C2C2C\` + 暖橙强调 \`#E07A2F\`；关键词用 \`[[词]]\` 渲染色块高亮，核心锚点用 \`{{词}}\` 渲染手绘弧线底线。
- 字数密度：单卡正文 **≤ 55 汉字**，精炼留白；每组允许嵌入 **1 个具象数字/尺度** 作现实钩子。`,
  },

  xiaohongshu: {
    uri: "skill://jiangwei/xiaohongshu-v2",
    version: "v2.1-builtin",
    name: "小红书图文内容生产规范",
    description: "面向小红书算法的 3:4 竖版高点击封面、强共鸣短卡、标签矩阵与合规避坑指南。",
    content: `# 小红书图文生产规范

## 1. 选题与封面钩子
- 封面标题控制在 **14–18 字**，突出“反常识结论 + 具象数字/人群痛点”。
- 视口尺寸：**1242×1660**（3:4），首图信息密度低、大字一眼可读。

## 2. 内页结构（5–6 卡）
- P1：强钩子封面（一眼停滑）
- P2：痛点共鸣 / 真实场景切入
- P3–P4：可落地的 3 条实操方法或算账拆解（拒绝空泛鸡汤）
- P5：避坑提醒 / 反常识边界
- P6（可选）：一页收藏清单 + 互动提问

## 3. 配文与标签
- 正文配文 **200–400 字**，短段换行，结尾抛一个低门槛二选一问题拉评论。
- 底部附 5–8 个精准话题标签（大词 2 个 + 垂类词 3 个 + 场景词 2 个）。
- 合规红线：严禁绝对化用语（“最”“第一”“稳赚”）、站外引流词及无授权人物肖像。`,
  },

  pipeline: {
    uri: "skill://jiangwei/pipeline-sop",
    version: "v2.1-builtin",
    name: "端到端全链路自动化 SOP（余舟心跳自检 → 搜索 → 选题 → 生成 → 生图 → KV 入队自动推稿）",
    description: "任何 Agent 拿到本 MCP 地址和 Token 后按此 5 步直接开工，确保全端统一品质。",
    content: `# 全链路自动化 SOP（Cloudflare Web MCP 中枢）

## 第 0 步（强制）：白名单门禁自检
- 立即调用 \`preflight_check_whitelist\`，系统自动识别当前 Agent 的出口 IP 并核验微信白名单状态。
- 若白名单未通过：系统自动调用 Resend 向管理员 Gmail 发送告警邮件（附带当前出口 IP），Agent 停止直推并等待放行（或按指示将稿件暂存 KV 队列）。

## 第 1 步：拉取最新热更新规范
- 调用 \`get_skill_playbook\`（\`longform\` / \`xiaolvshu\` / \`xiaohongshu\`）获取后台最新版本规范（基于读者反馈的迭代会实时下发到所有 Agent）。

## 第 2 步：检索与选题（复用已有搜索 MCP）
- 调用外部搜索 MCP 抓取权威一手数据与评论区争议点；如需早报/小绿书金句，调用内置免费工具 \`get_free_love_quote\`（自动 30 天去重）。

## 第 3 步：写稿、预检与生图
- 长文调用 \`format_wechat_html\`（自动排版 + 合规预检）。
- 生图调用 \`generate_image_ai\`（优先硅基流动 Secret；未配 Key 时自动走内置免费 Pollinations Flux，强制拼接无人物红线）；封面/图卡调用 \`render_cover_svg\` / \`render_cards_svg\`。

## 第 4 步：入库与发布
- 调用 \`save_draft_job\` 入 Cloudflare KV 队列，随后根据网络环境调用 \`publish_wechat_draft\` 或由本地固定 IP Agent / 浏览器 MCP 拉取入草稿箱并回写 \`mark_job_published\`。`,
  },
};

export async function getDynamicSkill(env, channel) {
  const base = DEFAULT_SKILLS[channel];
  if (!base) return null;
  if (env?.CONTENT_HUB) {
    const raw = await env.CONTENT_HUB.get(`skill_override:${channel}`);
    if (raw) {
      const ov = JSON.parse(raw);
      return {
        ...base,
        version: ov.version || "kv-custom",
        updated_at: ov.updated_at,
        content: ov.content,
        source: "kv_hot_update",
      };
    }
  }
  return { ...base, source: "builtin" };
}

export async function updateDynamicSkill(env, { channel, content, note = "" }) {
  if (!DEFAULT_SKILLS[channel]) {
    return { ok: false, error: `无效渠道: ${channel}，可选: longform / xiaolvshu / xiaohongshu / pipeline` };
  }
  if (!env?.CONTENT_HUB) {
    return { ok: false, error: "KV namespace CONTENT_HUB 未绑定。" };
  }
  const version = `kv-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}`;
  const record = {
    channel,
    version,
    note,
    updated_at: new Date().toISOString(),
    content,
  };
  await env.CONTENT_HUB.put(`skill_override:${channel}`, JSON.stringify(record));
  return { ok: true, channel, version, updated_at: record.updated_at, message: "技能已热更新，所有接入本 MCP 的 Agent 将立即使用新版规范。" };
}

export const PROMPTS = [
  {
    name: "write_longform_wechat",
    description: "按最新热更新的「My Publication · 独立观察」规范撰写一篇微信公众号深度长文。",
    arguments: [
      { name: "topic", description: "文章选题或核心新闻事件", required: true },
      { name: "facts", description: "通过搜索 MCP 获取的已核验数据与来源", required: false },
    ],
  },
  {
    name: "write_xiaolvshu_cards",
    description: "按最新热更新的「My Publication · 三余」规范创作一组 5 张小绿书（社群/城市/人生三域）。",
    arguments: [
      { name: "domain", description: "领域：社群 / 城市 / 人生", required: true },
      { name: "angle", description: "核心观察切口或现实尺度", required: true },
    ],
  },
  {
    name: "write_xiaohongshu_post",
    description: "按最新热更新的小红书规范生成 5-6 张竖版图卡内容、正文配文与标签矩阵。",
    arguments: [
      { name: "topic", description: "笔记主题", required: true },
      { name: "audience", description: "目标读者人群", required: false },
    ],
  },
];

const PROMPT_LEAK_PATTERNS = [
  /Negative prompt/i,
  /negative_prompt/i,
  /\bprompt\s*:/i,
  /生图提示/,
  /生成提示词/,
  /\bSDXL\b/i,
  /\bFLUX\b/i,
  /Z-Image(-Turbo)?/i,
  /\bKolors\b/i,
  /\bGemini\b/i,
  /\bOpenAI\b/i,
];

const AI_CLICHE_PATTERNS = [/总而言之/, /值得注意的是/, /系统会晃/, /不是.{1,18}而是/];

export function runContentGuard({ title = "", plainText = "", channel = "longform" }) {
  const issues = [];
  const warnings = [];
  if (!title.trim()) issues.push("缺少标题");
  if (channel === "longform" && title.length > 26) {
    warnings.push(`标题长度 ${title.length} 字，超出内部 26 字建议上限（微信接口上限 64 字）`);
  }
  if (/^#\s+/m.test(plainText)) issues.push("正文中残留一级标题 '# '，请移除");
  for (const re of PROMPT_LEAK_PATTERNS) {
    if (re.test(plainText)) issues.push(`正文命中生产痕迹词: ${re.source}`);
  }
  for (const re of AI_CLICHE_PATTERNS) {
    if (re.test(plainText)) warnings.push(`正文命中去AI语感警戒词: ${re.source}`);
  }
  if (channel === "longform" && plainText.length < 1200) {
    warnings.push(`正文仅 ${plainText.length} 字，低于常规 1800-2400 字建议区间`);
  }
  return { ok: issues.length === 0, charCount: plainText.length, titleLength: title.length, issues, warnings };
}
