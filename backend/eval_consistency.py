"""
設定矛盾檢測的量化評估（回應老師第 5 點：「設定矛盾檢測準確率」）。

做法：準備一組人工標註過的測資，每筆標明「應該有矛盾」或「應該沒有矛盾」，
丟給 /api/consistency_check，統計：
  - 偵測準確率（Accuracy）、精確率（Precision）、召回率（Recall）、F1
    以「整筆測資有沒有被判成 conflict」為單位。
  - 引文核對率：AI 給出的依據引文中，有多少能在原文逐字找到（可溯源程度）。
  - 平均回應時間。

執行（需要 backend/.env 的 GEMINI_API_KEY，或用 --key 帶自己的 Key）：
    python eval_consistency.py
    python eval_consistency.py --key AIza... --out eval_result.json

測資可以自己增加：照 CASES 的格式加在下面即可。
"""
import argparse
import json
import time

from fastapi.testclient import TestClient

import main

# expect: True = 應該抓到矛盾；False = 應該判定沒有矛盾
CASES = [
    # ---- 應該有矛盾 ----
    dict(name="舊傷卻狂奔", expect=True,
         bible="段雲飛：退役劍客，右腿有舊傷，不能長時間跑步或負重。",
         chapter="段雲飛在城門前停下腳步，按住隱隱作痛的右腿。",
         draft="段雲飛施展輕功在屋頂連續狂奔了半個時辰，輕鬆追上黑衣人。"),
    dict(name="酒精過敏卻喝酒", expect=True,
         bible="林曉：刑警，對酒精嚴重過敏，只要沾到就會全身起紅疹。",
         chapter="林曉對服務生搖頭：「我不能喝酒。」",
         draft="林曉在吧檯點了一杯威士忌一口氣乾完，臉色如常。"),
    dict(name="物品顏色不符", expect=True,
         bible="林曉的包包裡永遠放著一本銀色筆記本，是亡父的遺物。",
         chapter="林曉把銀色筆記本塞回包裡。",
         draft="她從包包裡掏出那本藍色筆記本，翻到最後一頁。"),
    dict(name="失聰卻聽見門鈴", expect=True,
         bible="伊萊：失去聽力的鐘錶師，靠讀唇語和震動感知外界。",
         chapter="伊萊感覺到桌面的震動，才知道有人在敲門。",
         draft="伊萊聽見門鈴響起，便放下手上的工作起身迎接客人。"),
    dict(name="無痛覺卻喊痛", expect=True,
         bible="零：實驗失敗的改造人，完全沒有痛覺。",
         chapter="零的手被玻璃劃開，他低頭看了一眼，繼續搬箱子。",
         draft="零的手指被門夾到，痛得大叫一聲，眼淚都流了出來。"),
    dict(name="已死角色再登場", expect=True,
         bible="師父沈墨：於第三章為保護主角戰死。",
         chapter="沈墨倒在雪地裡，再也沒有醒來。眾人將他葬在後山。",
         draft="隔天清晨，沈墨端著熱茶走進練武場，笑著問主角昨晚睡得好不好。"),
    dict(name="時間線矛盾", expect=True,
         bible="主角阿澄十七歲，高二。故事發生在九月開學第一週。",
         chapter="九月二日，開學第二天，阿澄在走廊撞見轉學生。",
         draft="寒假的最後一天，阿澄想起剛畢業那年夏天的事，她已經二十歲了。"),
    dict(name="能力限制", expect=True,
         bible="這個世界的魔法只能在月光下施展，白天施法會反噬施法者。",
         chapter="艾琳等到月亮升起，才開始畫法陣。",
         draft="正午的豔陽下，艾琳隨手一揮便召喚出火球，毫髮無傷。"),
    # ---- 應該沒有矛盾 ----
    dict(name="舊傷且慢行（一致）", expect=False,
         bible="段雲飛：退役劍客，右腿有舊傷，不能長時間跑步或負重。",
         chapter="段雲飛在城門前停下腳步，按住隱隱作痛的右腿。",
         draft="段雲飛拄著劍，一跛一跛地走過長街，比旁人慢了許多。"),
    dict(name="過敏且婉拒（一致）", expect=False,
         bible="林曉：刑警，對酒精嚴重過敏，只要沾到就會全身起紅疹。",
         chapter="林曉對服務生搖頭：「我不能喝酒。」",
         draft="同事遞來啤酒，林曉笑著推開，改點了一杯檸檬水。"),
    dict(name="失聰靠震動（一致）", expect=False,
         bible="伊萊：失去聽力的鐘錶師，靠讀唇語和震動感知外界。",
         chapter="伊萊感覺到桌面的震動，才知道有人在敲門。",
         draft="地板傳來細微的震動，伊萊抬頭，看見客人的嘴唇在動。"),
    dict(name="月光下施法（一致）", expect=False,
         bible="這個世界的魔法只能在月光下施展，白天施法會反噬施法者。",
         chapter="艾琳等到月亮升起，才開始畫法陣。",
         draft="滿月爬上塔頂，艾琳終於舉起法杖，銀色的光在指尖凝聚。"),
]


def run(key: str = "", out: str = ""):
    client = TestClient(main.app)
    headers = {"X-Gemini-Key": key} if key else {}
    tp = fp = fn = tn = 0
    quotes = verified = 0
    times, rows = [], []

    for c in CASES:
        body = {
            "draft_text": c["draft"],
            "draft_label": "測試草稿",
            "sources": [
                {"id": "entry", "kind": "entry", "label": "設定集", "text": c["bible"]},
                {"id": "ch1", "kind": "chapter", "label": "第 1 章", "chapter_id": "ch1", "text": c["chapter"]},
            ],
        }
        t = time.time()
        r = client.post("/api/consistency_check", json=body, headers=headers).json()
        dt = time.time() - t
        if r.get("status") != "success":
            print(f"✗ {c['name']}：呼叫失敗 {r.get('message')}")
            rows.append({**c, "error": r.get("message")})
            continue
        times.append(dt)
        issues = r["data"]["issues"]
        got = any(i["severity"] == "conflict" for i in issues)
        for i in issues:
            for ev in i["evidence"]:
                quotes += 1
                verified += ev["verified"]
        if c["expect"] and got: tp += 1
        elif c["expect"] and not got: fn += 1
        elif not c["expect"] and got: fp += 1
        else: tn += 1
        mark = "✓" if got == c["expect"] else "✗"
        print(f"{mark} {c['name']}：預期{'有' if c['expect'] else '無'}矛盾，判定{'有' if got else '無'}（{dt:.1f}s）")
        rows.append({**c, "detected": got, "issues": issues, "seconds": round(dt, 2)})

    n = tp + fp + fn + tn
    prec = tp / (tp + fp) if tp + fp else 0
    rec = tp / (tp + fn) if tp + fn else 0
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0
    summary = {
        "cases": n,
        "accuracy": round((tp + tn) / n, 3) if n else 0,
        "precision": round(prec, 3),
        "recall": round(rec, 3),
        "f1": round(f1, 3),
        "confusion": {"TP": tp, "FP": fp, "FN": fn, "TN": tn},
        "citation_verified_rate": round(verified / quotes, 3) if quotes else None,
        "avg_seconds": round(sum(times) / len(times), 2) if times else None,
    }
    print("\n" + json.dumps(summary, ensure_ascii=False, indent=2))
    if out:
        with open(out, "w", encoding="utf-8") as f:
            json.dump({"summary": summary, "cases": rows}, f, ensure_ascii=False, indent=2)
        print(f"詳細結果已寫入 {out}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", default="", help="用自己的 Gemini API Key 測（不填就用 .env 的共用金鑰）")
    ap.add_argument("--out", default="", help="把每筆結果存成 JSON")
    a = ap.parse_args()
    run(a.key, a.out)
