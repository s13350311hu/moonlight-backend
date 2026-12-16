/**
 * 作品脈絡檢索（RAG 的 R）。
 *
 * 作品資料都在使用者的瀏覽器（IndexedDB）裡，所以檢索也在前端做：
 *   1. 切塊：章節按段落合併成約 300 字一塊；設定集一個條目一塊；伏筆一條一塊。
 *   2. 打分：中文沒有空格，用「相鄰兩字」（bigram）當詞，算 BM25。
 *      不用向量嵌入，是因為那要另外呼叫 API、吃掉免費額度，而且要等；
 *      BM25 在本機毫秒級完成，對人名、物品名這類專有名詞的比對也很準。
 *   3. 實體加權：草稿裡提到的設定條目（含別名）一定帶上；提到同一批角色的前文片段加分。
 *   4. 依分數取前幾名，總字數有上限，再送給後端。
 *
 * 每一塊都帶 label（第幾章、第幾段）和 chapter_id，AI 回答時用 [S編號] 引用，
 * 前端就能把「依據」對回原文，讓使用者點過去看。
 */
import type { Chapter, Entry, Thread } from './db'

export type PassageKind = 'entry' | 'chapter' | 'thread' | 'bible' | 'note'

export interface Passage {
  id: string
  kind: PassageKind
  label: string
  text: string
  chapter_id?: string | null
  score?: number
}

const ENTRY_TYPE: Record<Entry['type'], string> = {
  character: '角色', place: '地點', item: '物件', lore: '設定',
}
const THREAD_STATUS: Record<Thread['status'], string> = {
  open: '未回收', paid: '已回收', dropped: '已放棄',
}

const CHUNK_CHARS = 320

export function chapterLabel(c: Chapter, index: number): string {
  return `第 ${index + 1} 章〈${c.title || '未命名'}〉`
}

/** 章節切塊：段落為單位，合併到約 CHUNK_CHARS 字。記下段落範圍好讓人找回原文。 */
export function chunkChapter(c: Chapter, index: number): Passage[] {
  const paras = (c.text || '').split(/\n+/).map((p) => p.trim()).filter(Boolean)
  const out: Passage[] = []
  let buf: string[] = []
  let start = 0
  const flush = (end: number) => {
    if (!buf.length) return
    const range = start === end ? `第 ${start + 1} 段` : `第 ${start + 1}–${end + 1} 段`
    out.push({
      id: `chapter:${c.id}#${start}`,
      kind: 'chapter',
      label: `${chapterLabel(c, index)}${range}`,
      text: buf.join('\n'),
      chapter_id: c.id,
    })
    buf = []
  }
  paras.forEach((p, i) => {
    if (!buf.length) start = i
    buf.push(p)
    if (buf.join('').length >= CHUNK_CHARS) flush(i)
  })
  flush(paras.length - 1)
  return out
}

export function entryPassage(e: Entry): Passage {
  const alias = e.aliases?.filter(Boolean).length ? `（別名：${e.aliases.join('、')}）` : ''
  return {
    id: `entry:${e.id}`,
    kind: 'entry',
    label: `設定集・${ENTRY_TYPE[e.type] ?? '設定'}「${e.name}」`,
    text: `${e.name}${alias}\n${e.body || ''}`.trim(),
  }
}

export function threadPassage(t: Thread, chapters: Chapter[]): Passage {
  const where = (id: string | null) => {
    const i = chapters.findIndex((c) => c.id === id)
    return i >= 0 ? chapterLabel(chapters[i], i) : '未指定'
  }
  return {
    id: `thread:${t.id}`,
    kind: 'thread',
    label: `伏筆「${t.title}」（${THREAD_STATUS[t.status]}）`,
    text: `伏筆：${t.title}\n說明：${t.note || '（無）'}\n埋在：${where(t.plantedIn)}\n預計回收：${where(t.payoffIn)}\n狀態：${THREAD_STATUS[t.status]}`,
    chapter_id: t.plantedIn,
  }
}

/** 中文取相鄰兩字，英數取整個單字。 */
export function tokenize(s: string): string[] {
  const out: string[] = []
  const lower = s.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9]+/g)) out.push(m[0])
  const han = lower.replace(/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, '|')
  for (const seg of han.split('|')) {
    if (seg.length === 1) out.push(seg)
    for (let i = 0; i + 1 < seg.length; i++) out.push(seg.slice(i, i + 2))
  }
  return out
}

/** Okapi BM25。k1、b 用常見預設值。 */
function bm25(query: string[], docs: string[][]): number[] {
  const k1 = 1.4, b = 0.75
  const N = docs.length
  const avg = docs.reduce((n, d) => n + d.length, 0) / Math.max(1, N)
  const df = new Map<string, number>()
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
  const q = [...new Set(query)]
  return docs.map((d) => {
    const tf = new Map<string, number>()
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1)
    let s = 0
    for (const t of q) {
      const f = tf.get(t)
      if (!f) continue
      const n = df.get(t) ?? 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / (avg || 1)))
    }
    return s
  })
}

export interface RetrieveOptions {
  /** 要檢查的章節，不把它自己當成參考資料。 */
  excludeChapterId?: string | null
  /** 最多幾筆。 */
  k?: number
  /** 總字數上限。 */
  budget?: number
}

/**
 * 依查詢文字從整部作品挑出最相關的片段。
 * 回傳順序：設定集 → 伏筆 → 前文，各類內部照分數排。
 */
export function retrieve(
  query: string,
  data: { chapters: Chapter[]; entries: Entry[]; threads: Thread[] },
  opt: RetrieveOptions = {},
): Passage[] {
  const { excludeChapterId = null, k = 14, budget = 9000 } = opt
  const { chapters, entries, threads } = data
  if (!query.trim()) return []

  const pool: Passage[] = [
    ...entries.map(entryPassage),
    ...threads.map((t) => threadPassage(t, chapters)),
    ...chapters.flatMap((c, i) => (c.id === excludeChapterId ? [] : chunkChapter(c, i))),
  ]
  if (!pool.length) return []

  // 草稿提到的設定條目（名字或別名）
  const mentioned = entries.filter((e) => [e.name, ...(e.aliases || [])].filter(Boolean).some((n) => query.includes(n)))
  const names = mentioned.flatMap((e) => [e.name, ...(e.aliases || [])]).filter(Boolean)
  const mentionedIds = new Set(mentioned.map((e) => `entry:${e.id}`))

  const scores = bm25(tokenize(query), pool.map((p) => tokenize(p.text)))
  const max = Math.max(...scores, 1e-9)
  pool.forEach((p, i) => {
    let s = scores[i] / max
    if (mentionedIds.has(p.id)) s += 10                      // 一定帶上
    else if (p.kind !== 'entry') {
      const hits = names.filter((n) => p.text.includes(n)).length
      s += Math.min(hits, 3) * 0.35                           // 同一批角色出場的段落
    }
    if (p.kind === 'thread' && p.chapter_id && p.chapter_id === excludeChapterId) s += 0.5
    p.score = s
  })

  const picked: Passage[] = []
  let used = 0
  for (const p of [...pool].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))) {
    if (picked.length >= k) break
    if ((p.score ?? 0) <= 0.05) break
    if (used + p.text.length > budget && picked.length) continue
    picked.push(p)
    used += p.text.length
  }

  const rank: Record<PassageKind, number> = { entry: 0, bible: 0, thread: 1, chapter: 2, note: 3 }
  return picked.sort((a, b) => rank[a.kind] - rank[b.kind] || (b.score ?? 0) - (a.score ?? 0))
}
