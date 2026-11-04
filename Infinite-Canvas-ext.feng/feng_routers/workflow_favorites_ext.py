"""Workflow favorites API for the feng plugin group.

- GET    /api/custom/feng/workflows        summary list of saved workflows
- GET    /api/custom/feng/workflows/{id}   full workflow (null when missing)
- POST   /api/custom/feng/workflows        save nodes + connections as a workflow
- DELETE /api/custom/feng/workflows/{id}   delete a workflow
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field

from feng_services import workflow_favorites_service


router = APIRouter(prefix="/api/custom/feng/workflows", tags=["feng-workflows"])


class WorkflowSaveRequest(BaseModel):
    name: Optional[str] = Field(None, description="工作流名称（可空，缺省为「未命名工作流」）")
    nodes: List[dict] = Field(default_factory=list, description="选中的节点列表")
    connections: List[dict] = Field(default_factory=list, description="节点间连线列表")


@router.get("")
async def list_workflows():
    workflows = workflow_favorites_service.list_workflows()
    return {"workflows": workflows}


@router.get("/{workflow_id}")
async def get_workflow(workflow_id: str):
    item = workflow_favorites_service.get_workflow(workflow_id)
    if item is None:
        return {"workflow": None}
    return {"workflow": item}


@router.post("", status_code=200)
async def save_workflow(request: WorkflowSaveRequest):
    item = workflow_favorites_service.save_workflow(
        request.name, request.nodes, request.connections
    )
    return {"workflow": item}


@router.delete("/{workflow_id}")
async def delete_workflow(workflow_id: str):
    ok = workflow_favorites_service.delete_workflow(workflow_id)
    return {"ok": ok}
