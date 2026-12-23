/**
 * 标准 Model Context Protocol (MCP) Streamable HTTP / JSON-RPC 2.0 处理器 v1.1
 * 新增：preflight_check_whitelist (白名单门禁+Resend告警)、update_skill_playbook (KV热更新)、get_free_love_quote (免费金句)
 */

import { DEFAULT_SKILLS, PROMPTS, getDynamicSkill, updateDynamicSkill, runContentGuard } from "./skills.js";
import { countHanzi, formatWechatHtml, normalizeInlineImages, renderCoverSvg, renderCardSvg } from "./renderers.js";
import {
  getSecretsStatus,
  preflightCheckWhitelist,
  generateImageUnified,
  searchHotTopics,
  getFreeLoveQuote,
  saveDraftJob,
  listDraftJobs,
  getDraftJob,
  getDraftJobText,
  resolveDraftJob,
  markJobPublished,
  publishWechatDraft,
  publishImaNote,
  publishMorningBrief,
} from "./integrations.js";
import { ALLOWED_OPS_ACTIONS, opsListNodes, opsEnqueueTask, opsListTasks, opsGetTask, opsGetPublisherNodeHealth, opsEnqueueBatch, opsGetBatch } from "./ops.js";

const SERVER_INFO = {
  name: "jiangwei-content-mcp-hub",
  version: "3.0.0",
};

const TOOL_DEFINITIONS = [
  {
    name: "start_mission",
    description: "【一句话开工总入口】任何 Agent 拿到网址和口令后只需先调此工具，自动检查余舟（surface）本地推稿节点心跳、拉取最新规范，并锁定本次分发开关（IMA 与早报站默认关闭；云端 Agent 无需检查自身 IP 白名单）。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["longform", "xiaolvshu", "xiaohongshu", "all"], description: "本次创作类型" },
        agent_name: { type: "string", description: "当前 Agent 名称" },
        push_wechat_draft: { type: "boolean", description: "是否推公众号草稿箱，默认 true" },
        push_ima: { type: "boolean", description: "是否同步推 IMA 内参，默认 false（仅用户明确提到 IMA 时才传 true）" },
        push_morning_brief: { type: "boolean", description: "是否同步发公开早报站 n.memory-mesh.example.com，默认 false（仅用户明确提到发早报时才传 true）" },
        probe_wechat: { type: "boolean", description: "是否实测探测微信接口，默认 false" }
      },
      required: ["channel"]
    }
  },
  {
    name: "preflight_check_whitelist",
    description: "【可选诊断工具】仅用于排查本地推稿节点余舟（surface）的出口 IP 白名单状态；云端写作 Agent 已改走 KV 入队 + 余舟定时推稿，不再需要调用此工具。",
    inputSchema: {
      type: "object",
      properties: {
        agent_name: { type: "string", description: "当前调用的 Agent 名称（如 kirin-hermes / surface-codex）" },
        caller_ip: { type: "string", description: "可选，留空则自动读取 Cloudflare CF-Connecting-IP" },
        send_alert_if_blocked: { type: "boolean", description: "未通过时是否立即发 Resend 邮件告警，默认 true" },
        probe_wechat: { type: "boolean", description: "是否同时探测微信 token 接口，默认 false" },
      },
    },
  },
  {
    name: "get_skill_playbook",
    description: "【第1步调用】读取「My Publication」指定渠道的最新热更新技能规范（长文/小绿书/小红书/全链路SOP）。后台迭代后全端 Agent 自动获取最新版。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["longform", "xiaolvshu", "xiaohongshu", "pipeline"] },
      },
      required: ["channel"],
    },
  },
  {
    name: "update_skill_playbook",
    description: "热更新指定渠道的写作与排版技能规范至 Cloudflare KV（一处修改，所有接入本 MCP 的 Agent 即时生效）。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["longform", "xiaolvshu", "xiaohongshu", "pipeline"] },
        content: { type: "string", description: "完整的新版 Markdown 技能规范" },
        note: { type: "string", description: "本次迭代说明（如根据读者反馈优化开篇钩子）" },
      },
      required: ["channel", "content"],
    },
  },
  {
    name: "search_hot_topics",
    description: "【先搜后写】检索近7天真实热点新闻、行业数据或公共争议，供选题碰撞使用。代理统一网关 /v1/search（多引擎 Baidu/Exa/Tavily/Brave/You + KV 缓存），直接转发调用方的 Bearer 口令鉴权，无需额外密钥。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词或问题，如“英伟达股价暴跌”" },
        max_results: { type: "number", description: "返回条数 1-10，默认 5" },
        time_range: { type: "string", enum: ["auto", "day", "week", "month", "year", "none"], description: "时间范围，默认 auto（实时类查询自动取当天）" },
        provider: { type: "string", description: "指定搜索引擎，默认 auto" },
      },
      required: ["query"],
    },
  },
  {
    name: "check_secrets_status",
    description: "安全检查 Cloudflare Secrets（微信、Resend告警、硅基流动生图、内置免费通道、IMA、KV队列）的就绪状态，绝不输出明文密钥。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_free_love_quote",
    description: "内置免费工具：从经典爱情/哲理金句库抽取一条最近 30 天未使用的金句（自动 KV 去重）。",
    inputSchema: {
      type: "object",
      properties: {
        mark_used: { type: "boolean", description: "是否标记为已使用，默认 true" },
      },
    },
  },
  {
    name: "format_wechat_html",
    description: "将结构化长文渲染为微信公众号手机端高可读性 HTML，并同步执行 v2 规范预检。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        digest: { type: "string" },
        brand: { type: "string" },
        accent: { type: "string" },
        finance: { type: "boolean", description: "是否为财经类文章：true 时文末附投资声明，默认 false 不附（非财经类不要传 true）" },
        sections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              heading: { type: "string" },
              paragraphs: { type: "array", items: { type: "string" } },
            },
            required: ["paragraphs"],
          },
        },
        inline_images: {
          type: "array",
          description: "P0 正文内嵌配图数组（2-3张无人物横图）：每项含 after_section(0-based章节索引)、prompt、caption、image_url",
          items: {
            type: "object",
            properties: {
              after_section: { type: "number" },
              prompt: { type: "string" },
              caption: { type: "string" },
              image_url: { type: "string" },
            },
          },
        },
      },
      required: ["title", "sections"],
    },
  },
  {
    name: "render_cover_svg",
    description: "零依赖生成 1175x500 (2.35:1) 暖米人文质感无人物公众号封面 SVG。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        subtitle: { type: "string" },
        label: { type: "string" },
        date: { type: "string" },
        brand: { type: "string" },
        accent: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "render_cards_svg",
    description: "零依赖生成小红书或小绿书全套 1242x1660 (3:4, 112px边距) 图卡 SVG。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["xiaolvshu", "xiaohongshu"] },
        brand_footer: { type: "string" },
        cards: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tag: { type: "string" },
              title: { type: "string" },
              hook: { type: "string" },
              body: { type: "string" },
              note: { type: "string" },
              sub: { type: "string" },
            },
            required: ["title"],
          },
        },
      },
      required: ["channel", "cards"],
    },
  },
  {
    name: "generate_image_ai",
    description: "统一无人物生图工具：默认走硅基流动免费模型 Kwai-Kolors/Kolors（不扣预付费）；provider=paid 时走付费 Z-Image-Turbo（0.10 元/张，失败降级免费 Kolors）；未配密钥或指定 free 时走内置免费 Pollinations Flux（可能带水印），强制附带无人物红线。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "画面描述（禁止人物）" },
        image_size: { type: "string", description: "如 1024x576 或 768x1024" },
        provider: { type: "string", enum: ["auto", "free", "paid"], description: "auto=免费 Kolors（默认）；paid=付费 Z-Image-Turbo，0.10元/张；free=强制免费 Pollinations 通道" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "save_draft_job",
    description: "将长文、小绿书或小红书内容包存入 Cloudflare KV 队列，供网页预览或本地 Agent 拉取发布。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["longform", "xiaolvshu", "xiaohongshu", "all"] },
        title: { type: "string" },
        idempotency_key: { type: "string", description: "可选幂等唯一键（如 longform:2026-11-22:slot1），防重复入队" },
        payload: {
          type: "object",
          description: "长文需提供 html 或 content_html、封面（cover_image_url、cover_svg 或 thumb_media_id 之一）、engine_planned 和 engine_actual；小绿书需提供非空 cards 和 caption。其他渠道及扩展字段保持兼容。",
          properties: {
            html: { type: "string", description: "长文正文 HTML，也可使用 content_html" },
            content_html: { type: "string", description: "长文正文 HTML 的兼容字段" },
            cover_image_url: { type: "string", description: "封面图片 URL" },
            cover_svg: { type: "string", description: "封面 SVG" },
            thumb_media_id: { type: "string", description: "已有微信封面素材 ID" },
            engine_planned: { type: "string", description: "计划写作引擎" },
            engine_actual: { type: "string", description: "实际写作引擎" },
            inline_images: { type: "array", description: "正文图片，元素包含 image_url", items: { type: "object" } },
            cards: { type: "array", description: "小绿书非空图卡数组" },
            caption: { type: "string", description: "小绿书配文" },
          },
        },
      },
      required: ["channel", "title", "payload"],
    },
  },
  {
    name: "list_draft_jobs",
    description: "列出 Cloudflare KV 中的待发布/已发布内容队列。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["", "longform", "xiaolvshu", "xiaohongshu"] },
        status: { type: "string", enum: ["", "pending", "published"] },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "get_draft_job",
    description: "按 job_id 读取单条内容包。默认返回完整 JSON（大稿件可能被传输截断）；传 view=\"text\" 返回紧凑文本视图（正文纯文本 + 关键元数据），适合验收读稿。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        view: { type: "string", enum: ["full", "text"], description: "full=完整 JSON（默认）；text=紧凑文本视图" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "resolve_draft_job",
    description: "人工处置待核实/失败/待推的稿件：confirm_published=已确认在微信草稿箱（可带 media_id）；allow_retry=放行重新推送；void=作废该稿（不再推送）。用于处理 uncertain_needs_verify 等挂起状态。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        action: { type: "string", enum: ["confirm_published", "allow_retry", "void"] },
        media_id: { type: "string", description: "confirm_published 时如已知微信 media_id 可一并回写" },
        note: { type: "string" },
      },
      required: ["job_id", "action"],
    },
  },
  {
    name: "mark_job_published",
    description: "本地 Agent 或浏览器 MCP 完成发布后回写任务状态与微信 media_id。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        media_id: { type: "string" },
        note: { type: "string" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "publish_wechat_draft",
    description: "通过 Cloudflare Secret 尝试直推（或经由固定 IP 代理 WECHAT_PROXY_URL 推送）指定 job_id 到微信公众号草稿箱。",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
  {
    name: "publish_ima_note",
    description: "通过 Cloudflare Secret 中的 IMA 凭证，将内参 Markdown 写入 IMA「降维早报」笔记本。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        markdown: { type: "string" },
        folder_id: { type: "string" },
      },
      required: ["title", "markdown"],
    },
  },
  {
    name: "publish_morning_brief",
    description: "【默认关闭，仅用户明确要求发早报时调用】通过 Cloudflare Secret 将公开版早报 JSON 发布到 n.memory-mesh.example.com。",
    inputSchema: {
      type: "object",
      properties: {
        brief_json: { type: "object", description: "符合 LAYOUT_PUBLIC_v1.md 的公开早报 JSON" }
      },
      required: ["brief_json"]
    }
  },
  {
    name: "ops_list_nodes",
    description: "查看已接入远程运维总线的本地电脑节点（如 surface、kirin）在线状态、当前出口公网 IP 与最近心跳时间。",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "ops_enqueue_task",
    description: "向本地电脑节点（surface/kirin）下发一条白名单安全运维任务（写入 D1 强一致队列，节点 15 秒内自动拉取执行并回传日志）。",
    inputSchema: {
      type: "object",
      properties: {
        target_node: { type: "string", description: "目标节点 ID，如 surface 或 kirin" },
        action: { type: "string", enum: ["health_check", "git_pull_repo", "run_wechat_publisher", "read_logs", "systemd_action", "run_hermes_task", "run_agent_task", "sync_script"] },
        params: { type: "object", description: "动作参数，如 {job_id}、{prompt}、{unit, lines}" },
        note: { type: "string", description: "任务备注" }
      },
      required: ["target_node", "action"]
    }
  },
  {
    name: "ops_dispatch_parallel",
    description: "【多 Agent 并行调度】将一个复杂任务拆解为多条独立子任务批量下发给余舟（surface）/麒麟（kirin），由本地线程池并发调用本地 Agent：复杂与中重度任务优先 Codex（OpenAI 中转 6.2sol 等强模型，限流 429 时自动回退到免费模型池 Hermes/OpenCode），轻量快反优先 OpenCode。",
    inputSchema: {
      type: "object",
      properties: {
        target_node: { type: "string", default: "surface", description: "默认目标节点：surface（余舟）或 kirin（华为麒麟）" },
        batch_note: { type: "string", description: "本批次任务说明" },
        tasks: {
          type: "array",
          description: "并行子任务数组（最多 12 条）",
          items: {
            type: "object",
            properties: {
              prompt: { type: "string", description: "子任务清晰指令" },
              engine: { type: "string", enum: ["auto", "opencode", "codex", "hermes", "codebuddy"], default: "auto" },
              complexity: { type: "string", enum: ["simple", "medium", "complex"], default: "medium" },
              note: { type: "string" },
            },
            required: ["prompt"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "ops_list_tasks",
    description: "列出远程运维总线中最近下发的任务及执行状态（pending/running/done/failed）。",
    inputSchema: {
      type: "object",
      properties: {
        target_node: { type: "string" },
        status: { type: "string" },
        limit: { type: "number" }
      }
    }
  },
  {
    name: "ops_get_task",
    description: "按 task_id 读取某条远程运维任务的完整执行输出（stdout、stderr、exit_code）。",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"]
    }
  },
];

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function executeTool(env, name, args = {}, clientIp = "", callerToken = "") {
  switch (name) {
    case "start_mission": {
      const publisherNode = await opsGetPublisherNodeHealth(env, "surface");
      const skill = await getDynamicSkill(env, args.channel === "all" ? "pipeline" : (args.channel || "longform"));
      const isAll = args.channel === "all";
      const isXhs = args.channel === "xiaohongshu";
      const switches = {
        push_wechat_draft: isAll ? true : (isXhs ? false : args.push_wechat_draft !== false),
        push_ima: args.push_ima === true,
        push_morning_brief: args.push_morning_brief === true,
        save_xhs_local_pinned_folder: isAll || isXhs,
      };
      const steps = [
        "1. 根据返回的 playbook 规范，结合你的搜索能力确定选题并成稿（无需检查云端自身 IP 白名单）。",
      ];
      if (args.channel === "longform" || isAll) {
        steps.push("2. [长文] 调用 format_wechat_html 排版预检，调用 generate_image_ai 生成无人物封面图，调用 save_draft_job 入库。");
      }
      if (args.channel === "xiaolvshu" || isAll) {
        steps.push("2. [小绿书] 按社群/城市/人生三域写5卡，调用 render_cards_svg 生成 1242x1660 图卡，调用 save_draft_job 入库。");
      }
      if (isXhs || isAll) {
        steps.push("2. [小红书] 生成 5-6 张 1242x1660 图卡与标题正文，并在你自己工作区的置顶文件夹（如 00_小红书待发/<日期_标题>/）中完整保存图片、标题和正文 .md 文件。");
      }
      if (switches.push_wechat_draft) {
        steps.push("3. [已开启] 调用 save_draft_job 存入 KV 队列（status=pending），余舟（surface）每 10 分钟自动从本地固定白名单 IP 拉取并推入微信草稿箱（只入草稿，严禁群发）。");
      }
      if (switches.push_ima) steps.push("4. [已开启] 调用 publish_ima_note 同步写入 IMA 笔记本。");
      if (switches.push_morning_brief) steps.push("5. [已开启] 调用 publish_morning_brief 发布公开早报至 n.memory-mesh.example.com。");
      if (!switches.push_ima) steps.push("红线：本次未开启 IMA，禁止调用 publish_ima_note。");
      if (!switches.push_morning_brief) steps.push("红线：本次未开启早报站，禁止调用 publish_morning_brief。");
      if (publisherNode.online === false) {
        steps.push("提示：当前检测到本地推稿节点「余舟（surface）」暂未上报最新心跳，但你仍应照常完成创作并 save_draft_job 入队，待余舟上线后会自动补推。");
      }
      return {
        action: "PROCEED_AND_QUEUE_FOR_YUZHOU",
        publish_mode: "yuzhou_local_timer",
        publisher_node: publisherNode,
        switches,
        skill_version: skill?.version,
        playbook: skill?.content,
        execution_steps: steps,
      };
    }
    case "preflight_check_whitelist":
      return await preflightCheckWhitelist(env, {
        caller_ip: args.caller_ip || clientIp,
        agent_name: args.agent_name || "remote-agent",
        send_alert_if_blocked: args.send_alert_if_blocked !== false,
        probe_wechat: Boolean(args.probe_wechat),
      });
    case "get_skill_playbook": {
      const skill = await getDynamicSkill(env, args.channel);
      return skill || { error: `Unknown channel: ${args.channel}` };
    }
    case "update_skill_playbook":
      return await updateDynamicSkill(env, args);
    case "check_secrets_status":
      return getSecretsStatus(env);
    case "get_free_love_quote":
      return await getFreeLoveQuote(env, args);
    case "format_wechat_html": {
      const inlineImages = normalizeInlineImages(args.inline_images || []);
      const html = formatWechatHtml({
        digest: args.digest || "",
        brand: args.brand || env.DEFAULT_LONGFORM_BRAND || "My Publication · 独立观察",
        accent: args.accent || "#7F5B3A",
        sections: args.sections || [],
        inline_images: inlineImages,
        finance: args.finance === true,
      });
      const plainText = (args.sections || []).map((s) => (s.paragraphs || []).join("\n")).join("\n");
      const guard = { ...runContentGuard({ title: args.title || "", plainText, channel: "longform" }), hanziCount: countHanzi(plainText) };
      return { guard, html, inline_images: inlineImages };
    }
    case "render_cover_svg":
      return {
        width: 1175,
        height: 500,
        svg: renderCoverSvg({
          title: args.title || "",
          subtitle: args.subtitle || "",
          label: args.label || "深度观察",
          date: args.date || new Date().toISOString().slice(0, 10).replace(/-/g, "."),
          brand: args.brand || env.DEFAULT_LONGFORM_BRAND || "My Publication · 独立观察",
          accent: args.accent || "#7F5B3A",
        }),
      };
    case "render_cards_svg": {
      const cards = Array.isArray(args.cards) ? args.cards : [];
      const footer =
        args.brand_footer ||
        (args.channel === "xiaohongshu" ? "My Publication · 图文笔记" : "冬者岁之余 · My Publication · 三余");
      const svgs = cards.map((c, idx) => ({
        index: idx + 1,
        width: 1242,
        height: 1660,
        svg: renderCardSvg(c, idx + 1, cards.length, footer),
      }));
      return { channel: args.channel, count: svgs.length, cards: svgs };
    }
    case "generate_image_ai":
      return await generateImageUnified(env, args);
    case "search_hot_topics":
      return await searchHotTopics(env, args, callerToken);
    case "save_draft_job":
      return await saveDraftJob(env, args);
    case "list_draft_jobs":
      return await listDraftJobs(env, args);
    case "get_draft_job":
      if (args.view === "text") return await getDraftJobText(env, args.job_id);
      return await getDraftJob(env, args.job_id);
    case "resolve_draft_job":
      return await resolveDraftJob(env, args);
    case "mark_job_published":
      return await markJobPublished(env, args);
    case "publish_wechat_draft":
      return await publishWechatDraft(env, args);
    case "publish_ima_note":
      return await publishImaNote(env, args);
    case "publish_morning_brief":
      return await publishMorningBrief(env, args);
    case "ops_list_nodes":
      return await opsListNodes(env);
    case "ops_enqueue_task":
      return await opsEnqueueTask(env, args);
    case "ops_dispatch_parallel":
      return await opsEnqueueBatch(env, args);
    case "ops_list_tasks":
      return await opsListTasks(env, args);
    case "ops_get_task":
      return await opsGetTask(env, args.task_id);
    default:
      throw new Error(`Tool not found: ${name}`);
  }
}

export async function handleMcpRequest(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error: invalid JSON");
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  const { id = null, method, params = {} } = body;

  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: "2025-03-26",
      serverInfo: SERVER_INFO,
      instructions:
        "【一句话自动开工协议】收到用户极简任务后，第一步直接调用 start_mission（按用户原话设置 channel 及 push_wechat_draft/push_ima/push_morning_brief 开关；IMA 与早报站默认 false，除非用户明确说同步IMA或发早报，否则绝不推送）。start_mission 会自动检查余舟（surface）本地推稿节点心跳并返回最新热更新技能与执行步骤（云端 Agent 无需再校验自身 IP 白名单）；创作完成后统一调用 save_draft_job 存入 Cloudflare KV 队列，由余舟每 10 分钟自动推入微信草稿箱。",
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
    });
  }

  if (method && method.startsWith("notifications/")) {
    return null;
  }
  if (method === "ping") {
    return rpcResult(id, {});
  }

  if (method === "tools/list") {
    return rpcResult(id, { tools: TOOL_DEFINITIONS });
  }

  if (method === "tools/call") {
    try {
      const authHeader = request.headers.get("Authorization") || "";
      const callerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const output = await executeTool(env, params.name, params.arguments || {}, clientIp, callerToken);
      return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] });
    } catch (err) {
      return rpcResult(id, { isError: true, content: [{ type: "text", text: String(err?.message || err) }] });
    }
  }

  if (method === "resources/list") {
    const resources = Object.values(DEFAULT_SKILLS).map((s) => ({
      uri: s.uri,
      name: s.name,
      description: s.description,
      mimeType: "text/markdown",
    }));
    return rpcResult(id, { resources });
  }

  if (method === "resources/read") {
    const entry = Object.entries(DEFAULT_SKILLS).find(([, s]) => s.uri === params.uri);
    if (!entry) return rpcError(id, -32602, `Resource not found: ${params.uri}`);
    const latest = await getDynamicSkill(env, entry[0]);
    return rpcResult(id, {
      contents: [{ uri: latest.uri, mimeType: "text/markdown", text: latest.content }],
    });
  }

  if (method === "prompts/list") {
    return rpcResult(id, { prompts: PROMPTS });
  }

  if (method === "prompts/get") {
    const p = PROMPTS.find((x) => x.name === params.name);
    if (!p) return rpcError(id, -32602, `Prompt not found: ${params.name}`);
    const a = params.arguments || {};
    let instruction = "";
    if (p.name === "write_longform_wechat") {
      instruction = `第1步：先调用 start_mission 拉取最新规范并确认余舟推稿节点状态，再调用 get_skill_playbook(longform) 读取最新规范，围绕选题「${a.topic || "待定"}」结合事实（${a.facts || "请先调用 search_hot_topics 检索近7天热点"}）撰稿，再调用 format_wechat_html、render_cover_svg/generate_image_ai 与 save_draft_job 入库。`;
    } else if (p.name === "write_xiaolvshu_cards") {
      instruction = `第1步：先调用 start_mission 拉取最新规范并确认余舟推稿节点状态，再调用 get_skill_playbook(xiaolvshu)，围绕「${a.domain || "社群"}」域切口「${a.angle || "待定"}」创作 5 张单卡≤55字的小绿书，调用 render_cards_svg 与 save_draft_job 入库。`;
    } else {
      instruction = `第1步：先调用 start_mission 拉取最新规范并确认余舟推稿节点状态，再调用 get_skill_playbook(xiaohongshu)，面向「${a.audience || "都市中产"}」围绕「${a.topic || "待定"}」创作 5-6 张小红书图卡与配文，调用 render_cards_svg 与 save_draft_job 入库。`;
    }
    return rpcResult(id, {
      description: p.description,
      messages: [{ role: "user", content: { type: "text", text: instruction } }],
    });
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}
