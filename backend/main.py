from fastapi import FastAPI, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from typing import Optional, List, Dict, Any, Tuple
import os
import re
import json
import sqlite3
import itertools
import threading
import time
import urllib.request
import urllib.error
from dotenv import load_dotenv
from prompts import OUTLINE_PROMPTS, STORY_BIBLE_SCAN_PROMPT, CONSISTENCY_PROMPT

# ==========================================
# 1. Gemini 呼叫引擎
#    金鑰來源有兩種：
#    (a) 使用者自己在前端填的 Key（放在 X-Gemini-Key 標頭，只在這次請求裡用，不落地、不印出）
#    (b) 伺服器環境變數 GEMINI_API_KEY 裡的共用金鑰池（逗號分隔，輪流使用）
#    有 (a) 就先用 (a)；(a) 也被限流時才退回 (b)。
#
#    直接打 REST API，而不是用 google-generativeai 的 genai.configure()：
#    configure() 是全域設定，FastAPI 會在多條執行緒同時處理請求，
#    A 使用者的 Key 可能被 B 的請求拿去用。每次呼叫自己帶 Key 就沒有這個問題。
# ==========================================
load_dotenv()

RAW_KEYS = os.getenv("GEMINI_API_KEY", "")
API_KEYS = [k.strip() for k in RAW_KEYS.split(",") if k.strip()]
_key_cycle = itertools.cycle(API_KEYS) if API_KEYS else None
_key_lock = threading.Lock()

MODEL_CANDIDATES = [
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
]
GEMINI_TIMEOUT = int(os.getenv("GEMINI_TIMEOUT", "60"))  # 秒
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

if API_KEYS:
    print(f"✅ 已載入 {len(API_KEYS)} 組 Gemini API Key 進入輪替池")
else:
    print("⚠️ 警告：找不到 GEMINI_API_KEY，只能使用使用者自帶的 Key")

QUOTA_HINT = "可以在面板右上角的「🔑」填入你自己的 Gemini API Key，就能繼續使用。"


class GeminiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message

    @property
    def retryable(self) -> bool:
        # 429 限流、503 過載、404 模型不存在 → 換下一個 Key 或模型
        return self.status in (429, 500, 503, 504, 404) or "RESOURCE_EXHAUSTED" in self.message

    @property
    def bad_key(self) -> bool:
        return self.status in (400, 401, 403) and (
            "API key" in self.message or "API_KEY" in self.message or "PERMISSION_DENIED" in self.message
        )


def call_gemini(api_key: str, model: str, prompt: str, json_mode: bool = False, temperature: Optional[float] = None) -> str:
    body: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": prompt}]}]}
    cfg: Dict[str, Any] = {}
    if json_mode:
        cfg["responseMimeType"] = "application/json"
    if temperature is not None:
        cfg["temperature"] = temperature
    if cfg:
        body["generationConfig"] = cfg

    req = urllib.request.Request(
        GEMINI_URL.format(model=model),
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=GEMINI_TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        try:
            detail = json.loads(detail)["error"]["message"]
        except Exception:
            pass
        raise GeminiError(e.code, str(detail))
    except urllib.error.URLError as e:
        raise GeminiError(503, f"連不上 Gemini：{e.reason}")
    except TimeoutError:
        # 模型太忙、遲遲不回 → 當成可重試，換下一個模型
        raise GeminiError(504, f"{model} 回應逾時")

    try:
        parts = data["candidates"][0]["content"]["parts"]
        text = "".join(p.get("text", "") for p in parts)
    except (KeyError, IndexError):
        reason = data.get("promptFeedback", {}).get("blockReason") or "模型沒有回傳內容"
        raise GeminiError(422, f"AI 沒有產生結果（{reason}）")
    if not text.strip():
        raise GeminiError(422, "AI 回傳了空白內容")
    return text


def _next_server_key() -> str:
    with _key_lock:
        return next(_key_cycle)  # type: ignore[arg-type]


def generate_resilient(prompt: str, user_key: Optional[str] = None, json_mode: bool = False,
                       temperature: Optional[float] = None) -> Tuple[str, str]:
    """回傳 (文字, 金鑰來源)。金鑰來源是 'user' 或 'server'，讓前端顯示這次用的是誰的額度。"""
    user_key = (user_key or "").strip()

    if user_key:
        for model_name in MODEL_CANDIDATES:
            try:
                return call_gemini(user_key, model_name, prompt, json_mode, temperature), "user"
            except GeminiError as e:
                if e.bad_key:
                    raise RuntimeError("你填的 Gemini API Key 無效或沒有權限，請到「🔑」重新確認。")
                if e.retryable:
                    print(f"⚠️ [使用者 Key] 呼叫 {model_name} 受限（{e.status}），換下一個模型")
                    continue
                raise RuntimeError(e.message)
        print("⚠️ 使用者 Key 的所有模型都受限，改用伺服器共用金鑰池")

    if not API_KEYS:
        if user_key:
            raise RuntimeError("你的 API Key 目前也達到使用上限，請稍候一分鐘再試。")
        raise RuntimeError("伺服器尚未設定共用金鑰。" + QUOTA_HINT)

    for model_name in MODEL_CANDIDATES:
        for _ in range(len(API_KEYS)):
            current_key = _next_server_key()
            try:
                return call_gemini(current_key, model_name, prompt, json_mode, temperature), "server"
            except GeminiError as e:
                if e.retryable or e.bad_key:
                    print(f"⚠️ [Key ...{current_key[-4:]}] 呼叫 {model_name} 受限（{e.status}），切換下一組")
                    time.sleep(0.2)
                    continue
                raise RuntimeError(e.message)

    raise RuntimeError("共用的免費額度目前已達上限。" + QUOTA_HINT)


def ok(text: str, key_source: str) -> Dict[str, Any]:
    return {"status": "success", "data": text, "key_source": key_source}


def fail(e: Exception) -> Dict[str, Any]:
    return {"status": "error", "message": str(e)}


app = FastAPI(title="Moonlight Poetry API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "word_bank.db")


# ==========================================
# 2. SQLite 查詢共用輔助函式
# ==========================================
def query_word_bank(keyword: str = "", style: str = "", emotion: str = "", scenario: str = "", limit: int = 30) -> List[Dict[str, Any]]:
    if not os.path.exists(DB_PATH):
        return []

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    cursor = conn.cursor()

    conditions = []
    params: List[Any] = []

    if keyword and keyword.strip():
        kw = f"%{keyword.strip()}%"
        conditions.append("(word LIKE ? OR definition LIKE ?)")
        params.extend([kw, kw])

    if style and style.strip() and style != "全部風格":
        conditions.append("style LIKE ?")
        params.append(f"%{style.strip()}%")

    if emotion and emotion.strip() and emotion != "全部情緒":
        conditions.append("emotion LIKE ?")
        params.append(f"%{emotion.strip()}%")

    if scenario and scenario.strip() and scenario != "全部情境":
        conditions.append("scenario LIKE ?")
        params.append(f"%{scenario.strip()}%")

    sql = "SELECT word, style, emotion, scenario, texture, frequency, nuance, reminder, definition FROM words"
    if conditions:
        sql += " WHERE " + " AND ".join(conditions)
    sql += " LIMIT ?"
    params.append(int(limit))

    cursor.execute(sql, params)
    rows = cursor.fetchall()
    conn.close()

    return [dict(row) for row in rows]


# ==========================================
# 3. RAG 脈絡：前端檢索出來的片段
#    檢索在前端做（作品資料存在使用者的瀏覽器裡），這裡只負責把片段編號、
#    放進提示詞，並在回傳時核對 AI 引用的原文是不是真的在片段裡。
# ==========================================
class Passage(BaseModel):
    id: str = ""                       # 前端自己的識別，例如 entry:xxx / chapter:xxx#3
    kind: str = "bible"                # entry / chapter / thread / bible / note
    label: str = ""                    # 給人看的出處，例如「第 3 章〈雨夜〉第 2 段」
    text: str = ""
    chapter_id: Optional[str] = None   # 章節片段才有，前端用來跳轉


KIND_NAME = {"entry": "設定集", "chapter": "前文章節", "thread": "伏筆", "bible": "設定集", "note": "素材"}


def format_passages(passages: List[Passage], limit_chars: int = 12000) -> str:
    """把片段編成 [S1] [S2]…，讓 AI 用編號引用出處。總長度有上限，避免塞爆提示詞。"""
    out, used = [], 0
    for i, p in enumerate(passages, 1):
        t = p.text.strip()
        if not t:
            continue
        if used + len(t) > limit_chars:
            t = t[: max(0, limit_chars - used)]
        if not t:
            break
        out.append(f"[S{i}]（{KIND_NAME.get(p.kind, p.kind)}｜{p.label}）\n{t}")
        used += len(t)
    return "\n\n".join(out)


_PUNCT = re.compile(r"[\s　「」『』“”\"'‘’（）()，,。.、！!？?：:；;…—\-~～*]+")


def _norm(s: str) -> str:
    return _PUNCT.sub("", s or "")


def quote_found(quote: str, text: str) -> bool:
    """AI 說它引用了這句。忽略標點與空白後，檢查它是不是原文的一段。"""
    q = _norm(quote)
    return len(q) >= 2 and q in _norm(text)


def context_block(passages: List[Passage]) -> str:
    if not passages:
        return ""
    return (
        "\n\n以下是從作者這部作品裡檢索出的相關資料（設定集、前文、伏筆）。"
        "回答時要符合這些設定，不要寫出與它們矛盾的內容：\n" + format_passages(passages, 6000)
    )


# ==========================================
# 4. 舊版相容：精準搜尋 API
# ==========================================
class QueryRequest(BaseModel):
    keyword: str


@app.post("/api/lookup")
def lookup_word(request: QueryRequest):
    results = query_word_bank(keyword=request.keyword, limit=1)
    if results:
        res = results[0]
        return {
            "status": "success",
            "suggestion": res.get("definition", ""),
            "tag": res.get("style", "")
        }
    return {"status": "not_found", "message": "目前詞彙庫中找不到這個詞彙"}


# ==========================================
# 5. 模組一：多條件進階搜尋 API
# ==========================================
class AdvancedSearchRequest(BaseModel):
    keyword: Optional[str] = ""
    style: Optional[str] = ""
    emotion: Optional[str] = ""
    scenario: Optional[str] = ""


@app.post("/api/search_advanced")
def search_advanced(req: AdvancedSearchRequest):
    try:
        data = query_word_bank(
            keyword=req.keyword or "",
            style=req.style or "",
            emotion=req.emotion or "",
            scenario=req.scenario or "",
            limit=30
        )
        return {"status": "success", "count": len(data), "data": data}
    except Exception as e:
        return {"status": "error", "message": f"搜尋失敗：{str(e)}"}


# ==========================================
# 6. 使用者自帶 API Key：測試能不能用
# ==========================================
@app.post("/api/check_key")
def check_key(x_gemini_key: Optional[str] = Header(None)):
    key = (x_gemini_key or "").strip()
    if not key:
        return {"status": "error", "message": "沒有收到 API Key"}
    last = ""
    for model_name in MODEL_CANDIDATES:
        try:
            call_gemini(key, model_name, "回覆「好」一個字。", temperature=0)
            return {"status": "success", "model": model_name}
        except GeminiError as e:
            if e.bad_key:
                return {"status": "error", "message": "這組 Key 無效或沒有 Gemini API 權限"}
            last = e.message
            if e.retryable:
                continue
            return {"status": "error", "message": e.message}
    return {"status": "error", "message": f"Key 看起來有效，但目前所有模型都受限：{last}"}


# ==========================================
# 7. 模組二：AI 沉浸式擴寫與暖身引擎 API
# ==========================================
class ExpandRequest(BaseModel):
    base_text: str
    style: Optional[str] = ""
    emotion: Optional[str] = ""
    scenario: Optional[str] = ""
    context: List[Passage] = Field(default_factory=list)


@app.post("/api/expand_inspiration")
def expand_inspiration(req: ExpandRequest, x_gemini_key: Optional[str] = Header(None)):
    prompt = f"""
    你是一位精通文學修辭與小說創作的寫作大師。
    請根據以下提供的基礎句子與標籤，進行一段「沉浸式擴寫」，幫助作家找回寫作手感。

    基礎句子：{req.base_text}
    風格設定：{req.style if req.style else '無特定風格'}
    情緒設定：{req.emotion if req.emotion else '無特定情緒'}
    情境設定：{req.scenario if req.scenario else '無特定情境'}

    請提供 3 種不同運鏡角度或修辭手法的擴寫版本（每個版本約 50-100 字），要求文字優美、氛圍感強烈、排版清晰，務必使用繁體中文。
    若下方有作品資料，人物的外貌、能力、稱呼與所處地點要和資料一致。
    {context_block(req.context)}
    """

    try:
        return ok(*generate_resilient(prompt, x_gemini_key))
    except Exception as e:
        return fail(e)


# ==========================================
# 8. 模組三：AI 盲點診斷室 API
# ==========================================
class CoachRequest(BaseModel):
    draft_text: str
    context: List[Passage] = Field(default_factory=list)


@app.post("/api/writing_coach")
def writing_coach(req: CoachRequest, x_gemini_key: Optional[str] = Header(None)):
    if not req.draft_text.strip():
        return {"status": "error", "message": "請提供需要診斷的草稿內容。"}

    prompt = f"""
    你現在是一位溫和且專業的小說總編輯。請針對以下新人的文稿，給出具體且具建設性的診斷：
1. 溫暖鼓勵：挑選 1 個寫得最好的亮點（如氛圍描寫、角色情緒）。
2. 盲點診斷：具體指出 2 個最明顯的情節盲點（例如：視角漂移、缺乏感官動作、對話不自然）。
3. 修改示範：針對其中一個盲點給予 1~2 句改寫範例。
4. 若下方有作品的設定集與前文：指出這段文稿跟前文脈絡的銜接是否自然，提到資料時註明 [S編號]。

    請用繁體中文回覆，排版條列清晰。

    【新人文稿】：
    {req.draft_text}
    {context_block(req.context)}
    """

    try:
        return ok(*generate_resilient(prompt, x_gemini_key))
    except Exception as e:
        return fail(e)


# ==========================================
# 9. 模組四（舊版）：純文字的設定追蹤器，保留給舊前端
# ==========================================
class BibleRequest(BaseModel):
    bible_text: str
    draft_text: str


@app.post("/api/story_bible_scan")
def story_bible_scan(req: BibleRequest, x_gemini_key: Optional[str] = Header(None)):
    if not req.bible_text.strip() or not req.draft_text.strip():
        return {"status": "error", "message": "設定集與草稿皆不能為空"}

    user_input = f"""
【專案設定集】：
{req.bible_text}

【最新草稿】：
{req.draft_text}
"""
    prompt = f"{STORY_BIBLE_SCAN_PROMPT}\n\n{user_input}"

    try:
        return ok(*generate_resilient(prompt, x_gemini_key))
    except Exception as e:
        return fail(e)


# ==========================================
# 10. 模組四（新版）：可溯源的設定／劇情矛盾檢查
#     回傳結構化結果：每個問題都附上草稿原句、出處編號、出處原文、判斷依據。
#     伺服器再逐一核對引文，標出哪些引文確實出現在原文裡（verified），
#     讓使用者知道 AI 不是憑空捏造。
# ==========================================
class ConsistencyRequest(BaseModel):
    draft_text: str
    draft_label: str = "本章草稿"
    draft_chapter_id: Optional[str] = None
    sources: List[Passage] = Field(default_factory=list)


def _parse_json(text: str) -> Dict[str, Any]:
    t = text.strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", t, re.S)
        if m:
            return json.loads(m.group(0))
        raise


@app.post("/api/consistency_check")
def consistency_check(req: ConsistencyRequest, x_gemini_key: Optional[str] = Header(None)):
    sources = [s for s in req.sources if s.text.strip()]
    if not req.draft_text.strip() or not sources:
        return {"status": "error", "message": "需要草稿，以及至少一筆設定或前文資料"}

    prompt = (
        f"{CONSISTENCY_PROMPT}\n\n"
        f"【參考資料】\n{format_passages(sources)}\n\n"
        f"【待檢查草稿｜{req.draft_label}】\n{req.draft_text[:8000]}"
    )

    try:
        raw, key_source = generate_resilient(prompt, x_gemini_key, json_mode=True, temperature=0.2)
        result = _parse_json(raw)
    except json.JSONDecodeError:
        return {"status": "error", "message": "AI 回傳的格式無法解析，請再試一次"}
    except Exception as e:
        return fail(e)

    issues = []
    for it in result.get("issues", []) or []:
        if not isinstance(it, dict):
            continue
        refs = []
        for ref in it.get("evidence", []) or []:
            if not isinstance(ref, dict):
                continue
            sid = str(ref.get("source", "")).strip().upper().lstrip("[").rstrip("]")
            try:
                src = sources[int(sid.lstrip("S")) - 1]
            except (ValueError, IndexError):
                continue
            q = str(ref.get("quote", ""))
            refs.append({
                "source": f"S{sources.index(src) + 1}",
                "id": src.id,
                "kind": src.kind,
                "label": src.label,
                "chapter_id": src.chapter_id,
                "quote": q,
                "verified": quote_found(q, src.text),
            })
        dq = str(it.get("draft_quote", ""))
        issues.append({
            "severity": it.get("severity", "warning") if it.get("severity") in ("conflict", "warning") else "warning",
            "type": str(it.get("type", "")),
            "draft_quote": dq,
            "draft_verified": quote_found(dq, req.draft_text),
            "evidence": refs,
            "reason": str(it.get("reason", "")),
            "suggestion": str(it.get("suggestion", "")),
        })

    order = {"conflict": 0, "warning": 1}
    issues.sort(key=lambda x: order.get(x["severity"], 2))
    return {
        "status": "success",
        "key_source": key_source,
        "data": {
            "summary": str(result.get("summary", "")),
            "issues": issues,
            "draft_label": req.draft_label,
            "draft_chapter_id": req.draft_chapter_id,
            "source_count": len(sources),
        },
    }


# ==========================================
# 11. 模組五：新手大綱精靈 API
# ==========================================
class OutlineRequest(BaseModel):
    genre: str
    goal: str
    antagonist: str
    worldview: str
    context: List[Passage] = Field(default_factory=list)


@app.post("/api/outline_wizard")
def outline_wizard(req: OutlineRequest, x_gemini_key: Optional[str] = Header(None)):
    sys_prompt = OUTLINE_PROMPTS.get(req.genre, OUTLINE_PROMPTS["fantasy_adventure"])

    user_input = f"""
【作家填寫的核心要素】
- 主角渴望的目標 / 信念：{req.goal}
- 面臨的對手 / 最大阻礙：{req.antagonist}
- 世界觀與時代背景：{req.worldview}
"""
    prompt = (
        f"{sys_prompt}\n\n請根據以上資料協助梳理大綱與情節建議：\n{user_input}"
        f"{context_block(req.context)}\n"
        "若有作品資料，請讓大綱沿用既有角色與尚未回收的伏筆。請使用繁體中文條列式呈現。"
    )

    try:
        return ok(*generate_resilient(prompt, x_gemini_key))
    except Exception as e:
        return fail(e)
