"""Video clip API for the feng plugin group.

- POST /api/custom/video-clips       submit a split task (202 + task_id)
- GET  /api/custom/video-clips/probe probe fps/duration/resolution of a source
- GET  /api/custom/video-clips/{id}  poll task status / segments
- GET  /api/custom/video-clips       recent task list
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from feng_services import video_clip_service


router = APIRouter(prefix="/api/custom/video-clips", tags=["feng-video-clips"])


class ClipTaskRequest(BaseModel):
    source_url: str = Field(..., description="源视频 URL（/assets/output/... 或 http(s) 远程地址）")
    split_points: List[float] = Field(..., description="切分点（秒，递增，如 [0, 5, 8, 12]）")
    keep_indices: Optional[List[int]] = Field(None, description="要保留的段索引（默认全保留）")
    precise: bool = Field(False, description="精确模式（重编码，帧级精度）")
    canvas_id: Optional[str] = Field(None, description="回写目标画布 id（可选）")
    node_id: Optional[str] = Field(None, description="源视频所在节点 id（可选，与 canvas_id 同时提供才回写）")


@router.post("", status_code=202)
async def create_clip_task(request: ClipTaskRequest):
    context = {
        "canvas_id": request.canvas_id or "",
        "node_id": request.node_id or "",
    }
    record = video_clip_service.create_clip_task(request.model_dump(), context)
    return {
        "ok": True,
        "task_id": record["task_id"],
        "status": record["status"],
    }


@router.get("/probe")
async def probe_clip_video(url: str = Query(...)):
    return video_clip_service.probe_video(url)


@router.get("/{task_id}")
async def get_clip_task(task_id: str):
    record = video_clip_service.get_task(task_id)
    if not record:
        return {"ok": False, "error": "任务不存在"}
    return {
        "ok": True,
        "task_id": record["task_id"],
        "status": record["status"],
        "segments": record.get("segments") or [],
        "error": record.get("error") or "",
        "created_at": record.get("created_at"),
        "updated_at": record.get("updated_at"),
    }


@router.get("")
async def list_clip_tasks(limit: int = 20):
    tasks = video_clip_service.list_tasks(limit)
    return {
        "ok": True,
        "tasks": [
            {
                "task_id": item["task_id"],
                "status": item.get("status"),
                "source_url": item.get("source_url"),
                "segments": item.get("segments") or [],
                "error": item.get("error") or "",
                "created_at": item.get("created_at"),
                "updated_at": item.get("updated_at"),
            }
            for item in tasks
        ],
    }
