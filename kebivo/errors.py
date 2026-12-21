"""Stable API error responses without reflecting submitted values or tracebacks."""

import logging
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger("kebivo.errors")

IDEMPOTENCY_CONFLICT_MESSAGE = (
    "This Idempotency-Key was already used with different content. "
    "Send a new key, or leave the header off."
)
STORAGE_FULL_RETRY_MESSAGE = (
    "Kebivo's disk is full; free space on the /data volume, "
    "then retry with the same idempotency key"
)
STORAGE_FULL_MESSAGE = "Kebivo's disk is full; free space on the /data volume, then retry"


def field_message(field: str | None, code: str) -> str:
    """The message for one invalid field. Names the field, never the submitted value."""
    if code == "missing":
        return f"{field} is required" if field else "A value is required"
    if not field:
        return "Invalid value"
    # MCP reports a bad tag as "tags", REST as "tags.0": both mean the same fix.
    if field.split(".")[0] == "tags" and code in ("list_type", "string_type"):
        return "tags must be a list of strings"
    if code == "string_type":
        return f"{field} must be a string"
    if code == "dict_type":
        return f"{field} must be an object"
    return "Invalid value"


def error_response(
    status_code: int,
    code: str,
    message: str,
    request_id: str | None,
    details: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {
                "code": code,
                "message": message,
                "details": details or {},
                "request_id": request_id,
            }
        },
        headers=headers,
    )


def _code(status: int) -> str:
    return {
        400: "bad_request",
        401: "unauthorized",
        403: "forbidden",
        404: "not_found",
        409: "conflict",
        413: "payload_too_large",
        415: "unsupported_media_type",
        422: "validation_error",
        429: "rate_limited",
        500: "internal_error",
        507: "storage_full",
    }.get(status, f"http_{status}")


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        if not request.url.path.startswith("/api/v1"):
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
        if request.url.path == "/api/v1/feedback" and exc.status_code == 401:
            from kebivo.feedback_limits import record_feedback_auth_failure

            try:
                record_feedback_auth_failure(request)
            except HTTPException as limit_error:
                exc = limit_error
        message = exc.detail if isinstance(exc.detail, str) else "Request failed"
        headers = dict(exc.headers) if exc.headers else None
        code = {
            "Project token scope required": "scope_required",
            "Project corrections are disabled": "corrections_disabled",
            "Invalid idempotency key": "invalid_idempotency_key",
            IDEMPOTENCY_CONFLICT_MESSAGE: "idempotency_conflict",
            "Feedback storage busy; retry with the same idempotency key": "storage_busy",
            "Feedback storage busy; retry": "storage_busy",
        }.get(message, _code(exc.status_code))
        return error_response(
            exc.status_code,
            code,
            message,
            getattr(request.state, "request_id", None),
            headers=headers,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        fields = []
        for item in exc.errors():
            location = [
                str(part)
                for part in item.get("loc", ())
                if part not in {"body", "query", "path", "header"}
            ]
            field = ".".join(location)
            code = str(item.get("type", "invalid"))
            fields.append({"field": field, "code": code, "message": field_message(field, code)})
        return error_response(
            422,
            "validation_error",
            "Invalid request",
            getattr(request.state, "request_id", None),
            {"fields": fields},
        )

    @app.exception_handler(Exception)
    async def unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        logger.error("Unhandled exception class: %s", type(exc).__name__)
        return error_response(
            500,
            "internal_error",
            "Internal server error",
            getattr(request.state, "request_id", None),
        )
