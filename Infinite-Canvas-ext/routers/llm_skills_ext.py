from typing import Any, Dict

from fastapi import APIRouter, HTTPException

from services.llm_skill_service import SkillError, compile_skills, list_skills, read_skill


router = APIRouter(prefix="/api/custom/llm-skills", tags=["custom-llm-skills"])


@router.get("")
async def read_llm_skills():
    return {"ok": True, "skills": list_skills()}


@router.get("/{skill_id}")
async def read_llm_skill(skill_id: str):
    try:
        return {"ok": True, "skill": read_skill(skill_id, include_content=True)}
    except SkillError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/compile")
async def compile_llm_skills(payload: Dict[str, Any]):
    try:
        skill_ids = payload.get("skill_ids") or payload.get("skills") or []
        return {"ok": True, **compile_skills(skill_ids)}
    except SkillError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
