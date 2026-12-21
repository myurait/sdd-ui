import json

TESTED_AIDLC_VERSIONS = ("2.11.5", "2.12.0")
AIDLC_STAMP_PATH = ".claude/tools/data/aidlc-stamp.json"


def version_problem(repo):
    """導入先の AI-DLC のバージョンが試験済みの範囲の外のときの説明。範囲の中・記録ファイルなしなら None。"""
    stamp = repo / AIDLC_STAMP_PATH
    if not stamp.is_file():
        return None
    tested = "、".join(TESTED_AIDLC_VERSIONS)
    try:
        data = json.loads(stamp.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return f"{AIDLC_STAMP_PATH} を JSON として取得できません。試験済みのバージョン: {tested}"
    version = data.get("frameworkVersion") if isinstance(data, dict) else None
    if not isinstance(version, str) or not version:
        return f"{AIDLC_STAMP_PATH} に frameworkVersion がありません。試験済みのバージョン: {tested}"
    if version in TESTED_AIDLC_VERSIONS:
        return None
    return f"導入先のバージョン: {version}、試験済みのバージョン: {tested}"
