import { useState, useRef, useEffect, type CSSProperties, type ReactNode } from 'react';
import type { Chapter, Entry, Thread } from '../lib/db';
import { retrieve, chapterLabel, type Passage } from '../lib/rag';
import { api, getUserKey, setUserKey, maskKey, type KeySource } from '../lib/ai';

// 定義相容新舊後端的資料型別
interface SearchResult {
  // 新版 16 萬筆 SQLite 欄位
  word?: string;
  definition?: string;
  texture?: string;
  nuance?: string;
  // 舊版後端相容欄位
  keyword?: string;
  suggestion?: string;
  // 共用標籤欄位
  style?: string;
  emotion?: string;
  scenario?: string;
}

/** 矛盾檢查的結構化結果（後端 /api/consistency_check） */
interface Evidence {
  source: string;
  id: string;
  kind: string;
  label: string;
  chapter_id?: string | null;
  quote: string;
  verified: boolean;
}
interface Issue {
  severity: 'conflict' | 'warning';
  type: string;
  draft_quote: string;
  draft_verified: boolean;
  evidence: Evidence[];
  reason: string;
  suggestion: string;
}
interface ConsistencyResult {
  summary: string;
  issues: Issue[];
  draft_label: string;
  draft_chapter_id?: string | null;
  source_count: number;
}

interface Answer {
  text: string;
  keySource?: KeySource;
  sources: Passage[];
}

// 詞彙選單選項
const STYLE_OPTIONS = ["全部風格", "典雅古樸", "文學修辭", "書面中性", "白話口語", "生動摹聲", "莊重客套", "方言鄉土", "俚俗粗白", "外來新詞", "專業術語"];
const EMOTION_OPTIONS = ["全部情緒", "歡快明朗", "驚詫意外", "溫柔深情", "哀傷淒清", "憂慮不安", "激憤強烈", "羞愧懊悔", "恬淡閒適", "自負張揚", "讚揚欣賞", "貶抑譏諷", "中性客觀"];
const SCENARIO_OPTIONS = ["全部情境", "人物外貌", "神態動作", "內心情緒", "對話言談", "性格評價", "愛情婚戀", "自然景物", "時令氛圍", "感官描寫", "生活起居", "衝突戰鬥"];

// 6 種風格（已移除組員人名）
const OUTLINE_GENRES = [
  { key: 'historical_tactics', label: '⚔️ 古風權謀（三幕劇）' },
  { key: 'fantasy_adventure', label: '🐉 奇幻冒險（英雄旅程）' },
  { key: 'urban_romance', label: '🏙️ 現代都會愛情（細膩轉折）' },
  { key: 'fantasy_mystery', label: '🔮 奇幻懸疑（記憶與代價）' },
  { key: 'psychological_thriller', label: '🧠 心理驚悚（懸念反轉）' },
  { key: 'school_romance', label: '🏫 青春校園愛情（酸甜心動）' },
];

// Story Bible 預設測資（已移除組員人名）
const BIBLE_TEST_CASES = [
  {
    name: '武俠舊傷矛盾（段雲飛）',
    bible: '主角「段雲飛」右腿有舊傷，不能長時間跑步或負重；隨身佩帶一把名為「青霜」的長劍。',
    draft: '段雲飛施展輕功在屋頂連續狂奔了半個時辰，輕鬆追上黑衣人，落地時還順手用青霜劍擋下了重擊。'
  },
  {
    name: '酒精過敏矛盾（林曉）',
    bible: '女主角「林曉」對酒精嚴重過敏（只要沾到就會全身起紅疹）；包包裡永遠放著一本「銀色筆記本」。',
    draft: '林曉在吧檯點了一杯威士忌一口氣乾完，隨即從包包裡掏出藍色筆記本，迅速記下了嫌疑人的車牌號碼。'
  },
  {
    name: '聽力障礙矛盾（鐘錶師伊萊）',
    bible: '失去聽力的鐘錶師「伊萊」能透過修復古老機械來讀取與其相關的人的記憶。',
    draft: '伊萊聽見門鈴響起，他知道是上週委託的客人來了，便放下手上的工作起身迎接客人。'
  },
  {
    name: '無痛覺改造人矛盾（零）',
    bible: '「零」是實驗室做改造人實驗的實驗品，在實驗中出了差錯導致零沒有痛覺且不會產生任何感情。',
    draft: '朋友為了惡整零故意在他的水壺裡加辣椒水，不知情的零喝了一大口馬上吐了出來。'
  }
];

const resultBox: CSSProperties = { marginTop: '12px', minHeight: '120px', maxHeight: '300px', overflowY: 'auto', fontSize: '13px', backgroundColor: '#fff', padding: '12px', borderRadius: '8px', border: '1px solid #e5e7eb', whiteSpace: 'pre-wrap', lineHeight: '1.6', color: '#1f2937' };
const smallBtn: CSSProperties = { fontSize: '11px', padding: '3px 8px', backgroundColor: '#f3f4f6', border: '1px solid #d1d5db', borderRadius: '6px', cursor: 'pointer', color: '#374151' };
const tag = (bg: string, fg: string): CSSProperties => ({ fontSize: '10px', padding: '1px 6px', backgroundColor: bg, color: fg, borderRadius: '4px', whiteSpace: 'nowrap' });

function KeyBadge({ source }: { source?: KeySource }) {
  if (!source) return null;
  return (
    <span style={tag(source === 'user' ? '#dcfce7' : '#e0e7ff', source === 'user' ? '#166534' : '#3730a3')}>
      {source === 'user' ? '🔑 使用你的 API Key' : '☁️ 使用共用免費額度'}
    </span>
  );
}

/** 「AI 參考了哪些資料」：讓使用者看得到 RAG 檢索出的片段，[S編號] 也對得起來。 */
function SourceList({ sources, onJump }: { sources: Passage[]; onJump?: (chapterId: string, quote?: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!sources.length) return null;
  return (
    <div style={{ marginTop: '8px', fontSize: '12px', border: '1px dashed #d1d5db', borderRadius: '8px', padding: '6px 8px', backgroundColor: '#fafafa' }}>
      <button onClick={() => setOpen(!open)} style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, color: '#4b5563', fontSize: '12px' }}>
        {open ? '▾' : '▸'} 📎 AI 參考了作品中的 {sources.length} 筆資料（RAG 檢索）
      </button>
      {open && (
        <ol style={{ margin: '6px 0 0', paddingLeft: '20px' }}>
          {sources.map((s, i) => (
            <li key={s.id + i} style={{ marginBottom: '6px' }}>
              <b style={{ color: '#374151' }}>[S{i + 1}] {s.label}</b>
              {s.chapter_id && onJump && s.kind === 'chapter' && (
                <button style={{ ...smallBtn, marginLeft: '6px', padding: '0 6px' }} onClick={() => onJump(s.chapter_id!, s.text.slice(0, 30))}>前往</button>
              )}
              <div style={{ color: '#6b7280', whiteSpace: 'pre-wrap', maxHeight: '4.8em', overflow: 'hidden' }}>{s.text}</div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function RagToggle({ on, set, disabled }: { on: boolean; set: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: disabled ? '#9ca3af' : '#374151', marginBottom: '8px' }} title="從章節、設定集、伏筆中檢索相關片段一併交給 AI">
      <input type="checkbox" checked={on && !disabled} disabled={disabled} onChange={(e) => set(e.target.checked)} />
      參考作品脈絡（設定集／前文／伏筆）
      {disabled && <span>— 目前作品還沒有內容</span>}
    </label>
  );
}

function Quote({ children }: { children: ReactNode }) {
  return <span style={{ backgroundColor: '#fef9c3', padding: '0 2px', borderRadius: '3px' }}>「{children}」</span>;
}

export interface PoetryPanelProps {
  chapters?: Chapter[];
  entries?: Entry[];
  threads?: Thread[];
  currentChapterId?: string | null;
  /** 取得目前章節「編輯器裡」的最新文字（資料庫會晚 0.6 秒才存）。 */
  getCurrentText?: () => string;
  /** 跳到某一章，並盡量選取那段原文。 */
  onJump?: (chapterId: string, quote?: string) => void;
}

export function PoetryPanel({ chapters = [], entries = [], threads = [], currentChapterId = null, getCurrentText, onJump }: PoetryPanelProps) {
  const [style, setStyle] = useState('全部風格');
  const [emotion, setEmotion] = useState('全部情緒');
  const [scenario, setScenario] = useState('全部情境');

  const hasWork = entries.length > 0 || threads.length > 0 || chapters.some((c) => c.text?.trim());
  const [useRag, setUseRag] = useState(true);
  const ragOn = useRag && hasWork;
  const curIndex = chapters.findIndex((c) => c.id === currentChapterId);
  const current = curIndex >= 0 ? chapters[curIndex] : undefined;
  const currentText = () => (getCurrentText?.() ?? current?.text ?? '').trim();
  const ctx = (query: string, k = 8, budget = 4000) =>
    ragOn ? retrieve(query, { chapters, entries, threads }, { k, budget }) : [];

  // 模式 1：詞彙檢索
  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);

  // 模式 2：AI 擴寫
  const [baseText, setBaseText] = useState('');
  const [aiResult, setAiResult] = useState<Answer | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  // 模式 3：AI 盲點診斷
  const [draftText, setDraftText] = useState('');
  const [coachResult, setCoachResult] = useState<Answer | null>(null);
  const [isCoaching, setIsCoaching] = useState(false);

  // 模式 4：AI 設定追蹤 (Story Bible)
  const [bibleMode, setBibleMode] = useState<'chapter' | 'manual'>('chapter');
  const [bibleText, setBibleText] = useState('');
  const [chapterDraft, setChapterDraft] = useState('');
  const [scan, setScan] = useState<{ result?: ConsistencyResult; error?: string; keySource?: KeySource; sources: Passage[] } | null>(null);
  const [isScanning, setIsScanning] = useState(false);

  // 模式 5：新手大綱精靈
  const [genre, setGenre] = useState('historical_tactics');
  const [outlineGoal, setOutlineGoal] = useState('');
  const [outlineAntagonist, setOutlineAntagonist] = useState('');
  const [outlineWorldview, setOutlineWorldview] = useState('');
  const [outlineResult, setOutlineResult] = useState<Answer | null>(null);
  const [isOutlining, setIsOutlining] = useState(false);

  // 自帶 API Key
  const [showKey, setShowKey] = useState(false);
  const [userKey, setUserKeyState] = useState(getUserKey());
  const [keyDraft, setKeyDraft] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const [isChecking, setIsChecking] = useState(false);

  // UI
  const [activeTab, setActiveTab] = useState<'search' | 'ai' | 'coach' | 'bible' | 'outline'>('search');
  const [isOpen, setIsOpen] = useState(false);
  const [showBackpack, setShowBackpack] = useState(false);
  const [position, setPosition] = useState({ x: 50, y: 50 });
  const draggingRef = useRef(false);
  const startPosRef = useRef({ x: 0, y: 0 });

  useEffect(() => {
    try {
      const savedFavs = localStorage.getItem('moonlight_favorites');
      if (savedFavs) setFavorites(JSON.parse(savedFavs));
    } catch (e) {
      localStorage.removeItem('moonlight_favorites');
    }
    const savedBible = localStorage.getItem('moonlight_bible');
    if (savedBible) setBibleText(savedBible);
  }, []);

  const handleBibleChange = (text: string) => {
    setBibleText(text);
    localStorage.setItem('moonlight_bible', text);
  };

  const failText = (msg?: string) => '❌ ' + (msg || '發生未知錯誤');

  // ---- API Key ----
  const saveKey = async () => {
    const k = keyDraft.trim();
    if (!k) return;
    setIsChecking(true);
    setKeyMsg('驗證中…');
    const r = await api('/api/check_key', {}, k);
    setIsChecking(false);
    if (r.status === 'success') {
      setUserKey(k);
      setUserKeyState(k);
      setKeyDraft('');
      setKeyMsg(`✅ 驗證成功（可用模型：${String(r.model ?? '')}），已儲存在這台裝置。`);
    } else {
      setKeyMsg('❌ ' + (r.message || '驗證失敗'));
    }
  };
  const clearKey = () => {
    setUserKey('');
    setUserKeyState('');
    setKeyMsg('已移除，之後改用共用免費額度。');
  };

  // 搜尋詞庫
  const handleSearch = async () => {
    const r = await api<SearchResult[]>('/api/search_advanced', {
      keyword,
      style: style === '全部風格' ? '' : style,
      emotion: emotion === '全部情緒' ? '' : emotion,
      scenario: scenario === '全部情境' ? '' : scenario
    });
    if (r.status === 'success') setResults(r.data ?? []);
    else { setResults([]); if (r.message) alert(r.message); }
  };

  // AI 擴寫
  const handleAIExpand = async () => {
    if (!baseText.trim()) return alert("請先輸入一句基礎句子！");
    setIsGenerating(true);
    setAiResult(null);
    const sources = ctx(`${baseText}\n${currentText().slice(-400)}`);
    const r = await api('/api/expand_inspiration', {
      base_text: baseText,
      style: style === '全部風格' ? '' : style,
      emotion: emotion === '全部情緒' ? '' : emotion,
      scenario: scenario === '全部情境' ? '' : scenario,
      context: sources,
    });
    setAiResult({ text: r.status === 'success' ? String(r.data) : failText(r.message), keySource: r.key_source, sources: r.status === 'success' ? sources : [] });
    setIsGenerating(false);
  };

  // 盲點診斷
  const handleCoaching = async () => {
    if (!draftText.trim()) return alert("請先貼上草稿！");
    setIsCoaching(true);
    setCoachResult(null);
    const sources = ragOn
      ? retrieve(draftText, { chapters, entries, threads }, { k: 10, budget: 5000, excludeChapterId: draftText.trim() === currentText() ? currentChapterId : null })
      : [];
    const r = await api('/api/writing_coach', { draft_text: draftText, context: sources });
    setCoachResult({ text: r.status === 'success' ? String(r.data) : failText(r.message), keySource: r.key_source, sources: r.status === 'success' ? sources : [] });
    setIsCoaching(false);
  };

  // 設定追蹤掃描（可溯源版）
  const handleLogicScan = async () => {
    let draft = '', label = '', chapterId: string | null = null, sources: Passage[] = [];
    if (bibleMode === 'chapter') {
      if (!current) return alert('找不到目前章節');
      draft = currentText();
      if (!draft) return alert('這一章還沒有內容。');
      if (!entries.length && chapters.length <= 1 && !threads.length) {
        return alert('作品裡還沒有設定集、伏筆或其他章節可以比對。請先到右側「設定集」建立角色設定，或改用「手動貼上」。');
      }
      label = chapterLabel(current, curIndex);
      chapterId = current.id;
      sources = retrieve(draft, { chapters, entries, threads }, { excludeChapterId: current.id, k: 16, budget: 9000 });
      if (!sources.length) return alert('在設定集與前文裡找不到和這一章相關的資料。');
    } else {
      if (!bibleText.trim() || !chapterDraft.trim()) return alert("設定集與本章草稿都需要填寫！");
      draft = chapterDraft;
      label = '手動貼上的草稿';
      sources = [{ id: 'bible', kind: 'bible', label: '手動貼上的設定集', text: bibleText }];
    }
    setIsScanning(true);
    setScan(null);
    const r = await api<ConsistencyResult>('/api/consistency_check', {
      draft_text: draft, draft_label: label, draft_chapter_id: chapterId, sources,
    });
    setScan(r.status === 'success' ? { result: r.data, keySource: r.key_source, sources } : { error: failText(r.message), sources: [] });
    setIsScanning(false);
  };

  // 大綱精靈生成
  const handleOutlineGenerate = async () => {
    if (!outlineGoal.trim() || !outlineAntagonist.trim() || !outlineWorldview.trim()) {
      return alert("請填寫目標、困境與世界觀！");
    }
    setIsOutlining(true);
    setOutlineResult(null);
    const sources = ctx(`${outlineGoal}\n${outlineAntagonist}\n${outlineWorldview}`, 10, 5000);
    const r = await api('/api/outline_wizard', {
      genre,
      goal: outlineGoal,
      antagonist: outlineAntagonist,
      worldview: outlineWorldview,
      context: sources,
    });
    setOutlineResult({ text: r.status === 'success' ? String(r.data) : failText(r.message), keySource: r.key_source, sources: r.status === 'success' ? sources : [] });
    setIsOutlining(false);
  };

  const toggleFavorite = (word: string) => {
    const newFavs = favorites.includes(word) ? favorites.filter(f => f !== word) : [...favorites, word];
    setFavorites(newFavs);
    localStorage.setItem('moonlight_favorites', JSON.stringify(newFavs));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    startPosRef.current = { x: e.clientX - position.x, y: e.clientY - position.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) setPosition({ x: e.clientX - startPosRef.current.x, y: e.clientY - startPosRef.current.y });
  };
  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const renderAnswer = (a: Answer | null, placeholder: string) => (
    <>
      <div style={resultBox}>
        {a ? a.text : <p style={{ color: '#9ca3af', margin: 0 }}>{placeholder}</p>}
      </div>
      {a && (
        <div style={{ marginTop: '6px', display: 'flex', gap: '6px', alignItems: 'center' }}>
          <KeyBadge source={a.keySource} />
        </div>
      )}
      {a && <SourceList sources={a.sources} onJump={onJump} />}
    </>
  );

  const tabBtn = (id: typeof activeTab, label: string, color: string) => (
    <button onClick={() => setActiveTab(id)} style={{ flex: 1, padding: '6px 2px', border: 'none', background: 'none', borderBottom: activeTab === id ? `2px solid ${color}` : 'none', color: activeTab === id ? color : '#6b7280', fontWeight: activeTab === id ? 'bold' : 'normal', cursor: 'pointer' }}>{label}</button>
  );

  if (!isOpen) {
    return (
      <button onClick={() => setIsOpen(true)} style={{ position: 'fixed', bottom: '30px', right: '30px', padding: '12px 24px', backgroundColor: '#75a862', color: 'white', border: 'none', borderRadius: '30px', boxShadow: '0 4px 12px rgba(0,0,0,0.2)', cursor: 'pointer', zIndex: 9999, fontWeight: 'bold' }}>
        🌙 喚醒靈感
      </button>
    );
  }

  return (
    <div style={{ position: 'fixed', left: position.x, top: position.y, display: 'flex', gap: '10px', zIndex: 9999, color: '#1f2937' }}>
      {/* 主要面板 */}
      <div style={{ backgroundColor: '#f9fafb', border: '1px solid #d1d5db', borderRadius: '16px', boxShadow: '0 12px 30px rgba(0,0,0,0.2)', padding: '18px', width: '440px', maxHeight: '88vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' }}>

        {/* 面板標題列 */}
        <div onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'grab', marginBottom: '12px', paddingBottom: '8px', borderBottom: '1px solid #e5e7eb', touchAction: 'none' }}>
          <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 'bold', color: '#1f2937', userSelect: 'none' }}>🌙 月下語詩寫作助手</h3>
          <div>
            <button onPointerDown={(e) => e.stopPropagation()} onClick={() => setShowKey(!showKey)} title="使用自己的 Gemini API Key" style={{ border: 'none', background: 'none', cursor: 'pointer', marginRight: '6px', fontSize: '18px', position: 'relative' }}>
              🔑{userKey && <span style={{ position: 'absolute', top: 0, right: -2, width: 7, height: 7, borderRadius: 4, background: '#16a34a' }} />}
            </button>
            <button onPointerDown={(e) => e.stopPropagation()} onClick={() => setShowBackpack(!showBackpack)} title="開啟靈感背包" style={{ border: 'none', background: 'none', cursor: 'pointer', marginRight: '6px', fontSize: '18px' }}>🎒</button>
            <button onPointerDown={(e) => e.stopPropagation()} onClick={() => setIsOpen(false)} style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: '18px', color: '#9ca3af' }}>✕</button>
          </div>
        </div>

        {/* 自帶 API Key 設定 */}
        {showKey && (
          <div style={{ marginBottom: '12px', padding: '10px', backgroundColor: '#fff', border: '1px solid #e5e7eb', borderRadius: '10px', fontSize: '12px', lineHeight: 1.6 }}>
            <b>🔑 使用自己的 Gemini API Key</b>
            <p style={{ margin: '4px 0', color: '#4b5563' }}>
              共用的免費額度用完時，填入你自己的 Key 就能繼續使用。可以到{' '}
              <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Google AI Studio</a> 免費申請。
            </p>
            {userKey ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', margin: '6px 0' }}>
                <span style={tag('#dcfce7', '#166534')}>使用中</span>
                <code>{maskKey(userKey)}</code>
                <button style={smallBtn} onClick={clearKey}>移除</button>
              </div>
            ) : (
              <div style={{ color: '#6b7280', margin: '6px 0' }}>目前使用：共用免費額度</div>
            )}
            <div style={{ display: 'flex', gap: '6px' }}>
              <input type="password" autoComplete="off" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveKey()} placeholder={userKey ? '換一組 Key…' : '貼上 API Key（AIza…）'} style={{ flex: 1, padding: '6px 8px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db', backgroundColor: '#fff', color: '#111827' }} />
              <button onClick={saveKey} disabled={isChecking || !keyDraft.trim()} style={{ padding: '6px 10px', backgroundColor: isChecking ? '#9ca3af' : '#16a34a', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>驗證並儲存</button>
            </div>
            {keyMsg && <div style={{ marginTop: '6px' }}>{keyMsg}</div>}
            <p style={{ margin: '6px 0 0', color: '#9ca3af', fontSize: '11px' }}>
              Key 只存在這台裝置的瀏覽器，不會隨作品同步到雲端。使用時經由本站後端轉交 Google，後端不儲存也不記錄。
              用自己的 Key 時，先用你的額度；你的額度也滿了才會改用共用額度。
            </p>
          </div>
        )}

        {/* 頁籤列 */}
        <div style={{ display: 'flex', marginBottom: '14px', borderBottom: '2px solid #e5e7eb', fontSize: '13px' }}>
          {tabBtn('search', '詞彙檢索', '#75a862')}
          {tabBtn('ai', 'AI 擴寫', '#8e44ad')}
          {tabBtn('coach', '盲點診斷', '#e67e22')}
          {tabBtn('bible', '設定追蹤', '#e74c3c')}
          {tabBtn('outline', '大綱精靈', '#2563eb')}
        </div>

        {/* 詞彙標籤過濾選單 */}
        {(activeTab === 'search' || activeTab === 'ai') && (
          <div style={{ display: 'flex', gap: '6px', marginBottom: '12px' }}>
            <select value={style} onChange={(e) => setStyle(e.target.value)} style={{ width: '33%', padding: '6px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db' }}>
              {STYLE_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
            </select>
            <select value={emotion} onChange={(e) => setEmotion(e.target.value)} style={{ width: '33%', padding: '6px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db' }}>
              {EMOTION_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
            </select>
            <select value={scenario} onChange={(e) => setScenario(e.target.value)} style={{ width: '33%', padding: '6px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db' }}>
              {SCENARIO_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
            </select>
          </div>
        )}

        {/* 模式 1：詞彙檢索 */}
        {activeTab === 'search' && (
          <div>
            <div style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
              <input type="text" value={keyword} onChange={(e) => setKeyword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSearch()} placeholder="搜尋關鍵字 (例：秋天、寂寞)" style={{ flex: 1, padding: '7px 10px', fontSize: '13px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box' }} />
              <button onClick={handleSearch} style={{ padding: '7px 14px', backgroundColor: '#75a862', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>搜尋</button>
            </div>
            <div style={{ maxHeight: '320px', overflowY: 'auto', fontSize: '13px', backgroundColor: '#fff', padding: '10px', borderRadius: '8px', border: '1px solid #e5e7eb' }}>
              {results.length === 0 ? (
                <p style={{ color: '#9ca3af', margin: '10px 0' }}>無資料，請輸入關鍵字或篩選標籤後點擊搜尋。</p>
              ) : (
                results.map((res, idx) => {
                  const displayWord = res.word || res.suggestion || res.keyword || '精選詞彙';

                  return (
                    <div key={idx} style={{ padding: '8px 4px', borderBottom: '1px solid #f3f4f6' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '15px', fontWeight: 'bold', color: '#1f2937' }}>{displayWord}</span>
                        <button onClick={() => toggleFavorite(displayWord)} style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: '16px' }}>
                          {favorites.includes(displayWord) ? '❤️' : '🤍'}
                        </button>
                      </div>
                      <div style={{ display: 'flex', gap: '4px', margin: '4px 0', flexWrap: 'wrap' }}>
                        {res.style && <span style={tag('#fef3c7', '#92400e')}>{res.style}</span>}
                        {res.emotion && <span style={tag('#ffe4e6', '#9f1239')}>{res.emotion}</span>}
                        {res.texture && <span style={tag('#e0f2fe', '#075985')}>{res.texture}</span>}
                      </div>
                      {(res.definition || res.suggestion) && (
                        <p style={{ margin: '3px 0 0 0', color: '#4b5563', fontSize: '12px', lineHeight: '1.4' }}>
                          {res.definition || (res.suggestion ? `建議用詞：${res.suggestion}` : '')}
                        </p>
                      )}
                      {res.nuance && <p style={{ margin: '2px 0 0 0', color: '#6b7280', fontSize: '11px', fontStyle: 'italic' }}>💡 {res.nuance}</p>}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* 模式 2：AI 擴寫 */}
        {activeTab === 'ai' && (
          <div>
            <textarea value={baseText} onChange={(e) => setBaseText(e.target.value)} placeholder="輸入一句枯燥的基礎句子（例如：他走進雨中。）" style={{ width: '100%', height: '60px', marginBottom: '8px', padding: '8px', fontSize: '13px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box', resize: 'none' }} />
            <RagToggle on={useRag} set={setUseRag} disabled={!hasWork} />
            <button onClick={handleAIExpand} disabled={isGenerating} style={{ width: '100%', padding: '9px', backgroundColor: isGenerating ? '#9ca3af' : '#8e44ad', color: 'white', border: 'none', borderRadius: '6px', cursor: isGenerating ? 'not-allowed' : 'pointer', fontWeight: 'bold' }}>
              {isGenerating ? '✨ AI 運算中...' : '✨ 沉浸式擴寫'}
            </button>
            {renderAnswer(aiResult, '輸入句子並設定上方標籤，AI 會幫你生成三種不同角度的優美描寫。勾選「參考作品脈絡」時，人物外貌與設定會和你的設定集一致。')}
          </div>
        )}

        {/* 模式 3：AI 盲點診斷 */}
        {activeTab === 'coach' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '4px' }}>
              {current && <button style={smallBtn} onClick={() => setDraftText(currentText())}>📄 帶入目前章節</button>}
            </div>
            <textarea value={draftText} onChange={(e) => setDraftText(e.target.value)} placeholder="貼上約 100~500 字的草稿，讓 AI 編輯給你專業建議..." style={{ width: '100%', height: '80px', marginBottom: '8px', padding: '8px', fontSize: '13px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box', resize: 'vertical' }} />
            <RagToggle on={useRag} set={setUseRag} disabled={!hasWork} />
            <button onClick={handleCoaching} disabled={isCoaching} style={{ width: '100%', padding: '9px', backgroundColor: isCoaching ? '#9ca3af' : '#e67e22', color: 'white', border: 'none', borderRadius: '6px', cursor: isCoaching ? 'not-allowed' : 'pointer', fontWeight: 'bold' }}>
              {isCoaching ? '🩺 編輯審稿中...' : '🩺 請 AI 教練給建議'}
            </button>
            {renderAnswer(coachResult, '將卡關的段落貼上來，幫你突破盲點。參考作品脈絡時，AI 也會檢查這段和前文是否銜接。')}
          </div>
        )}

        {/* 模式 4：AI 設定追蹤（可溯源） */}
        {activeTab === 'bible' && (
          <div>
            <div style={{ display: 'flex', gap: '6px', marginBottom: '10px' }}>
              {(['chapter', 'manual'] as const).map((m) => (
                <button key={m} onClick={() => { setBibleMode(m); setScan(null); }} style={{ flex: 1, padding: '6px', fontSize: '12px', borderRadius: '6px', cursor: 'pointer', border: bibleMode === m ? '1px solid #e74c3c' : '1px solid #d1d5db', backgroundColor: bibleMode === m ? '#fee2e2' : '#fff', color: bibleMode === m ? '#b91c1c' : '#374151', fontWeight: bibleMode === m ? 'bold' : 'normal' }}>
                  {m === 'chapter' ? '📖 檢查目前章節' : '✂️ 手動貼上／測試案例'}
                </button>
              ))}
            </div>

            {bibleMode === 'chapter' ? (
              <div style={{ fontSize: '12px', color: '#4b5563', backgroundColor: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '8px 10px', marginBottom: '8px', lineHeight: 1.6 }}>
                <div>檢查對象：<b>{current ? chapterLabel(current, curIndex) : '（無）'}</b></div>
                <div>比對來源：設定集 {entries.length} 筆、伏筆 {threads.length} 條、其他章節 {Math.max(0, chapters.length - 1)} 章</div>
                <div style={{ color: '#9ca3af' }}>系統會從整部作品中檢索與本章最相關的片段交給 AI 比對，結果會標出依據的章節與原文。</div>
              </div>
            ) : (
              <>
                <div style={{ marginBottom: '10px' }}>
                  <span style={{ fontSize: '12px', color: '#4b5563', fontWeight: 'bold' }}>快速載入測試案例：</span>
                  <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '6px' }}>
                    {BIBLE_TEST_CASES.map((tc, idx) => (
                      <button key={idx} type="button" onClick={() => { handleBibleChange(tc.bible); setChapterDraft(tc.draft); }} style={{ ...smallBtn, backgroundColor: '#e5e7eb' }}>
                        {tc.name}
                      </button>
                    ))}
                  </div>
                </div>
                <div style={{ marginBottom: '8px' }}>
                  <label style={{ fontSize: '12px', color: '#374151', fontWeight: 'bold' }}>📚 專案設定集</label>
                  <textarea value={bibleText} onChange={(e) => handleBibleChange(e.target.value)} placeholder="例如：男主角右腿有舊傷不能跑步..." style={{ width: '100%', height: '55px', marginTop: '4px', padding: '6px 8px', boxSizing: 'border-box', resize: 'vertical', backgroundColor: '#fffdf5', border: '1px solid #fde68a', borderRadius: '6px', fontSize: '12px' }} />
                </div>
                <div style={{ marginBottom: '8px' }}>
                  <label style={{ fontSize: '12px', color: '#374151', fontWeight: 'bold' }}>✍️ 本章草稿</label>
                  <textarea value={chapterDraft} onChange={(e) => setChapterDraft(e.target.value)} placeholder="貼上寫好的章節內容..." style={{ width: '100%', height: '55px', marginTop: '4px', padding: '6px 8px', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '12px' }} />
                </div>
              </>
            )}

            <button onClick={handleLogicScan} disabled={isScanning} style={{ width: '100%', padding: '9px', backgroundColor: isScanning ? '#9ca3af' : '#e74c3c', color: 'white', border: 'none', borderRadius: '6px', cursor: isScanning ? 'not-allowed' : 'pointer', fontWeight: 'bold', fontSize: '14px' }}>
              {isScanning ? '🔍 邏輯掃描中...' : '🔍 AI 邏輯掃描'}
            </button>

            <div style={{ ...resultBox, whiteSpace: 'normal', maxHeight: '420px' }}>
              {!scan && <p style={{ color: '#9ca3af', margin: 0 }}>{bibleMode === 'chapter' ? '點擊掃描，AI 會比對本章與設定集、前文、伏筆。' : '點擊上方按鈕帶入測試案例，再點擊掃描觀察 AI 揪錯能力。'}</p>}
              {scan?.error && <div>{scan.error}</div>}
              {scan?.result && (
                <>
                  <div style={{ marginBottom: '8px' }}>
                    {scan.result.issues.length === 0
                      ? <b style={{ color: '#15803d' }}>✅ 沒有發現矛盾</b>
                      : <b>發現 {scan.result.issues.filter(i => i.severity === 'conflict').length} 個衝突、{scan.result.issues.filter(i => i.severity === 'warning').length} 個提醒</b>}
                    {scan.result.summary && <div style={{ color: '#4b5563', marginTop: '2px' }}>{scan.result.summary}</div>}
                  </div>
                  {scan.result.issues.map((it, idx) => (
                    <div key={idx} style={{ border: `1px solid ${it.severity === 'conflict' ? '#fca5a5' : '#fcd34d'}`, backgroundColor: it.severity === 'conflict' ? '#fef2f2' : '#fffbeb', borderRadius: '8px', padding: '8px 10px', marginBottom: '8px' }}>
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '4px' }}>
                        <span style={tag(it.severity === 'conflict' ? '#dc2626' : '#d97706', '#fff')}>{it.severity === 'conflict' ? '⚠️ 衝突' : '💡 提醒'}</span>
                        {it.type && <span style={tag('#f3f4f6', '#374151')}>{it.type}</span>}
                      </div>

                      <div style={{ fontSize: '12px', marginTop: '4px' }}>
                        <b>草稿原文</b>（{scan.result!.draft_label}）
                        {it.draft_verified
                          ? <span style={{ ...tag('#dcfce7', '#166534'), marginLeft: 4 }}>✓ 已核對</span>
                          : <span style={{ ...tag('#f3f4f6', '#6b7280'), marginLeft: 4 }} title="AI 引用的句子和原文不完全相同，請自行確認">未能逐字核對</span>}
                        {scan.result!.draft_chapter_id && onJump && (
                          <button style={{ ...smallBtn, marginLeft: 6, padding: '0 6px' }} onClick={() => onJump(scan.result!.draft_chapter_id!, it.draft_quote)}>定位</button>
                        )}
                        <div style={{ marginTop: 2 }}><Quote>{it.draft_quote}</Quote></div>
                      </div>

                      {it.evidence.length > 0 && (
                        <div style={{ fontSize: '12px', marginTop: '6px' }}>
                          <b>判斷依據</b>
                          {it.evidence.map((ev, j) => (
                            <div key={j} style={{ marginTop: '3px', paddingLeft: '8px', borderLeft: '3px solid #d1d5db' }}>
                              <span style={{ color: '#374151' }}>[{ev.source}] {ev.label}</span>
                              {ev.verified
                                ? <span style={{ ...tag('#dcfce7', '#166534'), marginLeft: 4 }}>✓ 原文已核對</span>
                                : <span style={{ ...tag('#f3f4f6', '#6b7280'), marginLeft: 4 }} title="AI 引用的句子和原文不完全相同，請自行確認">未能逐字核對</span>}
                              {ev.chapter_id && onJump && (
                                <button style={{ ...smallBtn, marginLeft: 6, padding: '0 6px' }} onClick={() => onJump(ev.chapter_id!, ev.quote)}>前往該章</button>
                              )}
                              <div><Quote>{ev.quote}</Quote></div>
                            </div>
                          ))}
                        </div>
                      )}

                      {it.reason && <div style={{ fontSize: '12px', marginTop: '6px' }}><b>判斷理由：</b>{it.reason}</div>}
                      {it.suggestion && <div style={{ fontSize: '12px', marginTop: '4px', color: '#1e40af' }}><b>修改建議：</b>{it.suggestion}</div>}
                    </div>
                  ))}
                </>
              )}
            </div>
            {scan?.result && (
              <div style={{ marginTop: '6px' }}><KeyBadge source={scan.keySource} /></div>
            )}
            {scan?.result && bibleMode === 'chapter' && <SourceList sources={scan.sources} onJump={onJump} />}
          </div>
        )}

        {/* 模式 5：新手大綱精靈 */}
        {activeTab === 'outline' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
              <label style={{ fontSize: '12px', color: '#374151', fontWeight: 'bold', whiteSpace: 'nowrap' }}>風格類型：</label>
              <select value={genre} onChange={(e) => setGenre(e.target.value)} style={{ flex: 1, padding: '6px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db' }}>
                {OUTLINE_GENRES.map(g => <option key={g.key} value={g.key}>{g.label}</option>)}
              </select>
            </div>
            <input type="text" value={outlineGoal} onChange={(e) => setOutlineGoal(e.target.value)} placeholder="1. 主角最渴望的目標 (例：找回失去的重要之人)" style={{ width: '100%', marginBottom: '6px', padding: '6px 8px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box' }} />
            <input type="text" value={outlineAntagonist} onChange={(e) => setOutlineAntagonist(e.target.value)} placeholder="2. 最大反派或心理困境 (例：尋找過程中逐漸失去記憶)" style={{ width: '100%', marginBottom: '6px', padding: '6px 8px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box' }} />
            <input type="text" value={outlineWorldview} onChange={(e) => setOutlineWorldview(e.target.value)} placeholder="3. 世界觀或時代背景 (例：記憶可換取財富的世界)" style={{ width: '100%', marginBottom: '6px', padding: '6px 8px', fontSize: '12px', borderRadius: '6px', border: '1px solid #d1d5db', boxSizing: 'border-box' }} />
            <RagToggle on={useRag} set={setUseRag} disabled={!hasWork} />
            <button onClick={handleOutlineGenerate} disabled={isOutlining} style={{ width: '100%', padding: '9px', backgroundColor: isOutlining ? '#9ca3af' : '#2563eb', color: 'white', border: 'none', borderRadius: '6px', cursor: isOutlining ? 'not-allowed' : 'pointer', fontWeight: 'bold' }}>
              {isOutlining ? '📜 構思大綱中...' : '📜 生成三幕劇大綱'}
            </button>
            {renderAnswer(outlineResult, '選擇風格並填寫 3 個問題，AI 總編為你生成大綱建議。參考作品脈絡時，大綱會沿用既有角色與未回收的伏筆。')}
          </div>
        )}

      </div>

      {/* 背包側邊欄 */}
      {showBackpack && (
        <div style={{ backgroundColor: '#fff', border: '1px solid #d1d5db', borderRadius: '16px', boxShadow: '0 12px 30px rgba(0,0,0,0.15)', padding: '15px', width: '200px', display: 'flex', flexDirection: 'column' }}>
          <h4 style={{ margin: '0 0 10px 0', borderBottom: '1px solid #e5e7eb', paddingBottom: '6px', fontSize: '14px', color: '#1f2937' }}>🎒 我的靈感庫</h4>
          {favorites.length === 0 ? <p style={{ fontSize: '12px', color: '#9ca3af' }}>背包空空的...</p> : (
            <ul style={{ paddingLeft: '18px', margin: 0, fontSize: '13px', overflowY: 'auto', flex: 1 }}>
              {favorites.map((fav, idx) => (
                <li key={idx} style={{ marginBottom: '8px', color: '#374151' }}>{fav}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
