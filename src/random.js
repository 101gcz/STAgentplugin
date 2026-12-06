/**
 * random.js — 随机事件（附加功能）
 * ============================================================
 * 职责：把大纲模型给出的标签落成「本轮随机事件块」。
 * 本文件是纯逻辑：不碰 DOM、不发请求，随机源可注入，自检据此复现结果。
 *
 * 链路（插件只负责插入顺序与随机，输出什么标签由两段规则文案决定）：
 *   大纲模型输出（正文 + 标签行）
 *     → parseTags：按「标签行前缀」读出本轮标签、把这些行从大纲里剥掉
 *     → filterPool：按标签筛选事件池（全部命中 / 任一命中；
 *       一个标签都没勾的事件不属于任何标签，只在缺标签 / 整池随机时才可能被抽到）
 *     → pickCount / pickEvents：区间取数 + 按权重不放回抽取
 *     → buildRandomBlock：自定义读取规则 + ①标题/内容
 *   拼好的块由 index.js 注入在大纲之后。
 *
 * 默认关闭（random.enabled = false），整条链路对插件原有行为零影响。
 *
 * 标签行写法（由「大纲模型标签标注规则」向模型说明，默认前缀「标签」）：
 *   标签：街区、白天          —— 独立成行，整行从大纲里剥掉
 *   标签=街区                 —— 同上，等号写法
 *   [[标签: 街区、白天]]       —— 夹在正文里也认，只剥标记本身
 * 前缀与后缀都可以在面板上改（tagPrefix / tagSuffix），标注规则与解析用同一套词；
 * 配了后缀就要求标签行以它收尾（例如 `标签：街区、白天｜`）。
 * 标签名必须先落在标签池里，否则本轮不触发。
 */

import { RANDOM_MARK_OPEN, RANDOM_MARK_CLOSE } from './constants.js';

/** 转义正则特殊字符 */
function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 去掉成对引号 / 括号与收尾标点，把一个原始取值整理干净 */
function cleanValue(raw) {
    let v = String(raw == null ? '' : raw).trim();
    // 引号与标点可能交替出现（“街区”。），反复剥几轮直到不再变化
    for (let i = 0; i < 4; i++) {
        const before = v;
        v = v.trim();
        v = v.replace(/^[`'"“”‘’「」『』【】\[\]（）()]+/, '');
        v = v.replace(/[`'"“”‘’「」『』【】\[\]（）()]+$/, '');
        v = v.replace(/[。，,；;、！!？?~～]+$/, '');
        if (v === before) break;
    }
    return v.trim();
}

/** 标签行前缀（默认「标签」；空配置按默认走） */
function prefixOf(s) {
    const r = (s && s.random) || {};
    return String(r.tagPrefix == null ? '' : r.tagPrefix).trim() || '标签';
}

/** 标签行后缀（可选）：写了就要求标签行以它收尾 */
export function suffixOf(s) {
    const r = (s && s.random) || {};
    return String(r.tagSuffix == null ? '' : r.tagSuffix).trim();
}

/** 标签池（已规整；这里再挡一次坏数据）。数量区间跟着标签一起带出来 */
export function tagList(s) {
    const r = (s && s.random) || {};
    return (Array.isArray(r.tags) ? r.tags : [])
        .filter(t => t && typeof t === 'object' && !Array.isArray(t) && t.name)
        .map(t => {
            const min = Math.max(1, Math.round(Number(t.countMin) || 1));
            return {
                id: String(t.id || ''),
                name: String(t.name),
                countMin: min,
                countMax: Math.max(min, Math.round(Number(t.countMax) || min)),
            };
        });
}

/** 一条事件上的标签 id（去空去重） */
export function tagIdsOf(e) {
    const raw = (e && e.tags) || [];
    const out = [];
    const seen = new Set();
    for (const x of (Array.isArray(raw) ? raw : [])) {
        const t = String(x == null ? '' : x).trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
    }
    return out;
}

/** 标签 id → 名字（找不到就退回 id 本身） */
export function tagNameOf(s, id) {
    const t = tagList(s).find(x => x.id === id);
    return t ? t.name : String(id || '');
}

/** 一条事件的标签名字（按事件里的顺序） */
export function tagNamesOf(s, e) {
    return tagIdsOf(e).map(id => tagNameOf(s, id)).filter(Boolean);
}

/** 启用状态的事件。配置在 settings.js 已规整过，这里再过滤一次，坏数据不进来 */
export function enabledEvents(s) {
    const r = (s && s.random) || {};
    const list = Array.isArray(r.events) ? r.events : [];
    return list.filter(e => e && e.enabled !== false);
}

/**
 * 从大纲正文里读本轮标签。
 *
 * 认两种写法（前缀来自设置，默认「标签」）：
 *   · 独立行：`标签：街区、白天` / `标签=街区` —— 整行从大纲里剥掉
 *   · 夹在正文：`[[标签: 街区]]` —— 只剥标记
 * 行里/标记里出现认不出的名字时记进 unknown，本轮不触发（不做猜测）。
 *
 * @param {string} outlineText 大纲模型输出（或面板上改过的大纲）
 * @param {object} s 配置
 * @returns {{
 *   tags: string[],                       // 读到的标签 id（按出现顺序）
 *   names: string[],                      // 上面对应的名字
 *   unknown: string[],                    // 写了但不在标签池里的名字
 *   stripped: string,                     // 剥掉标签行之后的大纲
 * }}
 */
export function parseTags(outlineText, s) {
    const text = String(outlineText == null ? '' : outlineText);
    const byName = new Map(tagList(s).map(t => [t.name, t]));
    const prefix = prefixOf(s);
    const suffix = suffixOf(s);
    // 行尾有后缀时，标签行必须以它收尾（后缀同时从行里剥掉）
    const reLine = suffix
        ? new RegExp('^\\s*' + escapeRe(prefix) + '\\s*[：:=]\\s*(.+?)\\s*' + escapeRe(suffix) + '\\s*$')
        : new RegExp('^\\s*' + escapeRe(prefix) + '\\s*[：:=]\\s*(.+?)\\s*$');
    const reSpan = new RegExp('\\[\\[\\s*' + escapeRe(prefix) + '\\s*[：:=]\\s*([^\\]\\n]+?)\\s*\\]\\]', 'g');

    const tags = [];
    const names = [];
    const unknown = [];
    const consumed = new Set();
    const spans = [];

    /** 把一段「街区、白天」读进结果；返回是否全部认得出 */
    const eat = (raw) => {
        let allKnown = true;
        for (const seg of String(raw).split(/[、,，;；\/／·]+/)) {
            const v = cleanValue(seg);
            if (!v) continue;
            const t = byName.get(v);
            if (!t) {
                allKnown = false;
                if (!unknown.includes(v)) unknown.push(v);
                continue;
            }
            if (!tags.includes(t.id)) {
                tags.push(t.id);
                names.push(t.name);
            }
        }
        return allKnown;
    };

    // ---- 独立行 ----
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const m = reLine.exec(lines[i]);
        if (!m) continue;
        // 整行都认得出才剥掉；有认不出的就留着（不猜，也不敢删正文）
        if (eat(m[1])) consumed.add(i);
    }

    // ---- [[…]] 标记（不跨行）----
    let m;
    while ((m = reSpan.exec(text)) !== null) {
        if (eat(m[1])) spans.push({ start: m.index, end: m.index + m[0].length });
    }

    // ---- 前后缀包裹：{街区、白天} / 【街区】 / 「街区」----
    // 前后缀都配置时，它们就是唯一的识别符：值夹在前后缀之间，不要求冒号
    // （前缀=「标签」、后缀=「｜」时写 标签街区、白天｜；前缀={、后缀=} 时写 {街区、白天}）。
    // 只处理「至少一个名字命中标签池」的包裹 —— 正文里碰巧出现的花括号原样保留、不误报。
    // 已被独立行 / [[…]] 认领的区间要跳过，避免同一段被读两遍（那会把「：」记成 unknown）。
    if (prefix && suffix) {
        // 行首偏移表：把「哪些行已被整行吃掉」换算成字符区间
        const lineStart = [];
        let off = 0;
        for (const ln of lines) { lineStart.push(off); off += ln.length + 1; }
        const used = [];
        for (const i of consumed) used.push([lineStart[i], lineStart[i] + lines[i].length]);
        for (const sp of spans) used.push([sp.start, sp.end]);
        const overlaps = (a, b) => used.some(([s, e]) => a < e && s < b);

        const reWrap = new RegExp(escapeRe(prefix) + '([^\\n]+?)' + escapeRe(suffix), 'g');
        let wm;
        while ((wm = reWrap.exec(text)) !== null) {
            const start = wm.index;
            const end = wm.index + wm[0].length;
            if (overlaps(start, end)) continue;   // 这处已被整行 / [[…]] 处理过
            // 兼容带冒号的旧写法：万一整行没被吃掉（有认不出的名字），这里把冒号剥掉再读
            const raw = String(wm[1]).replace(/^\s*[：:=]\s*/, '');
            const hit = String(raw).split(/[、,，;；\/／·]+/)
                .map(cleanValue).filter(Boolean).some(v => byName.has(v));
            if (!hit) continue;                   // 全是正文：不碰、不记 unknown
            if (eat(raw)) {
                spans.push({ start, end });
                used.push([start, end]);
            }
        }
    }

    return { tags, names, unknown, stripped: strip(text, consumed, spans) };
}

/** 把标签行 / 标签标记从大纲里剥掉（保留正文，不动其它行） */
function strip(text, consumed, spans) {
    let t = String(text);
    // [[…]] 里不含换行，先剥它不会改变行号
    for (const sp of spans.slice().sort((a, b) => b.start - a.start)) {
        t = t.slice(0, sp.start) + t.slice(sp.end);
    }
    if (!consumed.size) return t;
    return t.split('\n').filter((_, i) => !consumed.has(i)).join('\n');
}

/**
 * 某个标签这一轮的候选池（每个标签各抽各的，v3.20.0）。
 *
 * 一条事件要进 tagId 的池子，必须：
 *   · 启用着（enabled !== false），并且挂着 tagId；
 *   · 事件的「任意标签命中」勾着（默认）—— 带本轮任一标签就算命中；
 *     没勾（= 原来全局的「全部标签」）—— 还得带上本轮**全部**标签。
 * 一个标签都没勾的事件不属于任何标签，任何池子里都不会有它。
 */
export function poolForTag(events, roundTagIds, tagId) {
    const all = (Array.isArray(roundTagIds) ? roundTagIds : []).filter(Boolean);
    return (events || []).filter(e => {
        if (!e || e.enabled === false) return false;
        const own = tagIdsOf(e);
        if (!own.includes(tagId)) return false;
        if (e.anyMatch === false) return all.every(id => own.includes(id));
        return true;
    });
}

/** 一个标签这一轮抽几条：在它自己的 [countMin, countMax] 区间内随机取整 */
export function pickCount(tag, rng) {
    const rand = typeof rng === 'function' ? rng : Math.random;
    const min = Math.max(1, Math.round(Number(tag && tag.countMin) || 1));
    const max = Math.max(min, Math.round(Number(tag && tag.countMax) || min));
    const f = Math.min(1 - 1e-9, Math.max(0, Number(rand()) || 0));
    return min + Math.floor(f * (max - min + 1));
}

/** 按权重不放回抽取 count 条（权重缺省 1，等于均匀随机） */
export function pickEvents(pool, count, rng) {
    const rand = typeof rng === 'function' ? rng : Math.random;
    const items = (pool || []).slice();
    const n = Math.max(0, Math.min(Math.round(Number(count) || 0), items.length));
    const out = [];
    while (out.length < n) {
        let total = 0;
        for (const e of items) total += weightOf(e);
        const f = Math.min(1 - 1e-9, Math.max(0, Number(rand()) || 0));
        let r = f * total;
        let idx = items.length - 1;
        for (let i = 0; i < items.length; i++) {
            r -= weightOf(items[i]);
            if (r < 0) { idx = i; break; }
        }
        out.push(items[idx]);
        items.splice(idx, 1);
    }
    return out;
}

function weightOf(e) {
    const w = Math.round(Number(e && e.weight));
    return isFinite(w) && w > 0 ? Math.min(999, w) : 1;
}

export const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩',
    '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳'];

/**
 * 拼注入块：标签行 + 数量 + 自定义读取规则 + 逐条事件的标题与内容。
 */
export function buildRandomBlock(s, tagIds, chosen) {
    const r = (s && s.random) || {};
    const list = Array.isArray(chosen) ? chosen : [];
    const names = (Array.isArray(tagIds) ? tagIds : []).map(id => tagNameOf(s, id)).filter(Boolean);
    const suffix = names.length ? suffixOf(s) : '';
    const rows = [RANDOM_MARK_OPEN];

    rows.push('标签｜' + (names.length ? names.join('、') + suffix : '整池随机'));
    rows.push('数量｜' + list.length);

    const usage = String(r.usagePrompt || '').trim();
    if (usage) rows.push('', usage);

    list.forEach((e, i) => {
        const mark = CIRCLED[i] || `(${i + 1})`;
        rows.push('');
        rows.push(mark + ' ' + String(e.title || '').trim());
        const body = String(e.content || '').trim();
        if (body) rows.push(body);
    });

    rows.push(RANDOM_MARK_CLOSE);
    return rows.join('\n');
}

/**
 * 默认的「大纲模型标签标注规则」文案（面板里那份留空时用）。
 * 标签清单从标签池现算：加了标签、改了名字，这段文字跟着变。
 */
export function defaultTagInstruction(s) {
    const names = tagList(s).map(t => t.name);
    if (!names.length) return '';
    const prefix = prefixOf(s);
    const suffix = suffixOf(s);
    const example = names.slice(0, 2).join('、');
    const tail = '未给出标签时，本轮随机事件不触发。';
    // 配了后缀 = 包裹写法：前后缀就是唯一识别符，值夹在中间（如 {街区、白天}）。
    const wrap = suffix
        ? '本轮需要随机事件时，从可选标签里挑出适用的，用「' + prefix + '」和「' + suffix + '」包起来、单独成行给出，一行里可写多个；例如：'
        : '本轮需要随机事件时，从可选标签里挑出适用的，在回答末尾单独成行给出，多个用「、」分隔，例如：';
    const sample = suffix ? prefix + example + suffix : prefix + '：' + example;
    return '【随机事件标签】\n' + wrap + '\n' +
        sample + '\n' +
        '可选标签：' + names.join(' / ') + '\n' + tail;
}

/**
 * 拼给大纲模型的「标签标注规则」段：面板里写了就用写的，留空用自动生成的那份。
 * 未启用时返回空串（大纲提示词里不会多出这一段）。
 */
export function outlineInstructionText(s) {
    const r = (s && s.random) || {};
    if (r.enabled !== true) return '';
    const custom = String(r.outlineInstruction || '').trim();
    return custom || defaultTagInstruction(s);
}

/**
 * 一轮的完整计划：解析 → 筛选 → 取数 → 抽取 → 拼块。
 *
 * @param {object} s 配置
 * @param {string} outlineText 大纲正文
 * @param {Function} [rng] 随机源，测试时注入固定序列
 * @returns {{
 *   ok: boolean, disabled?: boolean, reason?: string,
 *   outline: string, block?: string,
 *   tags: string[], tagNames: string[],
 *   chosen: Array<object>,
 *   count?: number,
 *   perTag?: Array<{id:string, name:string, count:number}>,   // 每个标签各抽到几条
 * }}
 */
export function planRandom(s, outlineText, rng) {
    const text = String(outlineText == null ? '' : outlineText);
    const r = (s && s.random) || {};
    const empty = { ok: false, outline: text, tags: [], tagNames: [], chosen: [] };

    if (r.enabled !== true) return Object.assign({}, empty, { disabled: true, reason: '随机事件未启用' });

    const events = enabledEvents(s);
    if (!events.length) return Object.assign({}, empty, { reason: '事件池为空' });

    const tags = tagList(s);
    if (!tags.length) return Object.assign({}, empty, { reason: '尚未定义标签' });

    const parsed = parseTags(text, s);
    if (parsed.unknown.length) {
        return Object.assign({}, empty, {
            reason: `标签「${parsed.unknown[0]}」不在标签清单里`,
        });
    }

    // 没读到标签就是不触发（v3.20.0 删掉了「整池随机」那条路）
    if (!parsed.tags.length) {
        return Object.assign({}, empty, { reason: '未读到标签', outline: parsed.stripped });
    }

    // ---- 每个标签各抽各的（v3.20.0）----
    // 读到几个标签就各抽各的：数量取该标签自己的区间；同一条事件被两个标签都抽中时
    // 只写一次（去重，不重复占版面），但两个标签都算抽到过它。
    const chosen = [];
    const seen = new Set();
    const perTag = [];
    for (const tid of parsed.tags) {
        const tag = tags.find(t => t.id === tid) || { id: tid, name: tagNameOf(s, tid) };
        const pool = poolForTag(events, parsed.tags, tid);
        const want = Math.min(pickCount(tag, rng), pool.length);
        const picked = pickEvents(pool, want, rng);
        perTag.push({ id: tag.id, name: tag.name, count: picked.length });
        for (const e of picked) {
            const key = e.id || e.title;
            if (seen.has(key)) continue;
            seen.add(key);
            chosen.push(e);
        }
    }

    if (!chosen.length) {
        return Object.assign({}, empty, {
            reason: '筛选后事件池为空',
            outline: parsed.stripped,
            tags: parsed.tags,
            tagNames: parsed.names,
            perTag,
        });
    }

    return {
        ok: true,
        outline: parsed.stripped,
        block: buildRandomBlock(s, parsed.tags, chosen),
        tags: parsed.tags,
        tagNames: parsed.names,
        chosen,
        count: chosen.length,
        perTag,
    };
}
