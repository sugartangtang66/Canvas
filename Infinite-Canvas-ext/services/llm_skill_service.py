import os
import re
from typing import Any, Dict, Iterable, List


EXT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SKILLS_ROOT = os.path.join(EXT_ROOT, "skills")
MAX_SKILL_BYTES = 120_000
MAX_COMPILED_CHARS = 24_000
SKILL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")


class SkillError(ValueError):
    pass


def ensure_skills_root() -> None:
    os.makedirs(SKILLS_ROOT, exist_ok=True)
    example_dir = os.path.join(SKILLS_ROOT, "image-prompt-polisher")
    example_path = os.path.join(example_dir, "SKILL.md")
    if os.path.exists(example_path):
        return
    os.makedirs(example_dir, exist_ok=True)
    with open(example_path, "w", encoding="utf-8") as f:
        f.write(
            "# Image Prompt Polisher\n\n"
            "## Purpose\n"
            "Rewrite rough user input into a concise, production-ready image prompt.\n\n"
            "## Rules\n"
            "- Preserve the user's core intent and concrete constraints.\n"
            "- Keep product identity, material, color, logo placement, and viewpoint requirements explicit.\n"
            "- Remove filler words and ambiguous phrasing.\n"
            "- Output only the final prompt unless the user asks for explanation.\n"
        )


def normalize_skill_id(skill_id: str) -> str:
    value = str(skill_id or "").strip()
    if not value or not SKILL_ID_RE.fullmatch(value):
        raise SkillError("Skill ID is invalid.")
    return value


def skill_dir(skill_id: str) -> str:
    ensure_skills_root()
    safe_id = normalize_skill_id(skill_id)
    path = os.path.abspath(os.path.join(SKILLS_ROOT, safe_id))
    if os.path.commonpath([SKILLS_ROOT, path]) != SKILLS_ROOT:
        raise SkillError("Skill path is outside the skills directory.")
    return path


def skill_path(skill_id: str) -> str:
    path = os.path.join(skill_dir(skill_id), "SKILL.md")
    if not os.path.isfile(path):
        raise SkillError("Skill not found.")
    return path


def _first_heading(text: str, fallback: str) -> str:
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            title = stripped.lstrip("#").strip()
            if title:
                return title[:120]
    return fallback


def _description(text: str) -> str:
    lines: List[str] = []
    in_frontmatter = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "---" and not lines:
            in_frontmatter = True
            continue
        if in_frontmatter:
            if stripped == "---":
                in_frontmatter = False
            continue
        if not stripped or stripped.startswith("#"):
            if lines:
                break
            continue
        lines.append(stripped)
        if len(" ".join(lines)) > 220:
            break
    return " ".join(lines)[:260]


def read_skill(skill_id: str, include_content: bool = True) -> Dict[str, Any]:
    path = skill_path(skill_id)
    stat = os.stat(path)
    if stat.st_size > MAX_SKILL_BYTES:
        raise SkillError("Skill file is too large.")
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()
    data: Dict[str, Any] = {
        "id": normalize_skill_id(skill_id),
        "title": _first_heading(content, skill_id),
        "description": _description(content),
        "size": stat.st_size,
        "updated_at": int(stat.st_mtime * 1000),
    }
    if include_content:
        data["content"] = content
    return data


def list_skills() -> List[Dict[str, Any]]:
    ensure_skills_root()
    skills: List[Dict[str, Any]] = []
    for name in sorted(os.listdir(SKILLS_ROOT), key=str.lower):
        try:
            if not SKILL_ID_RE.fullmatch(name):
                continue
            path = os.path.join(SKILLS_ROOT, name, "SKILL.md")
            if not os.path.isfile(path):
                continue
            skills.append(read_skill(name, include_content=False))
        except Exception:
            continue
    return skills


def compile_skills(skill_ids: Iterable[str]) -> Dict[str, Any]:
    compiled_parts: List[str] = []
    selected: List[Dict[str, Any]] = []
    seen = set()
    for raw_id in skill_ids or []:
        try:
            skill_id = normalize_skill_id(raw_id)
        except SkillError:
            continue
        if skill_id in seen:
            continue
        seen.add(skill_id)
        skill = read_skill(skill_id, include_content=True)
        selected.append({key: skill[key] for key in ("id", "title", "description", "updated_at")})
        content = str(skill.get("content") or "").strip()
        if not content:
            continue
        compiled_parts.append(f"## Skill: {skill['title']} ({skill['id']})\n\n{content}")
        if len("\n\n".join(compiled_parts)) >= MAX_COMPILED_CHARS:
            break
    compiled = "\n\n---\n\n".join(compiled_parts).strip()
    if len(compiled) > MAX_COMPILED_CHARS:
        compiled = compiled[:MAX_COMPILED_CHARS].rstrip() + "\n\n[Skill content truncated by Canvas extension.]"
    if compiled:
        compiled = (
            "You have access to the following Canvas LLM node skills. "
            "Follow them as instruction context for this request. "
            "Do not mention the skills unless the user explicitly asks.\n\n"
            f"{compiled}"
        )
    return {"skills": selected, "compiled": compiled}
