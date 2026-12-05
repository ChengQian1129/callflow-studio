from __future__ import annotations

import dataclasses
import time
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple


@dataclass(frozen=True)
class AIUpstream:
    name: str
    url: str
    key: str
    priority: int = 0
    stream: Optional[bool] = None
    rate_limit_window_secs: Optional[int] = None
    rate_limit_max_requests: Optional[int] = None
    preferred_model: Optional[str] = None
    model_fallbacks_raw: Optional[str] = None
    mode: str = "auto"  # auto | chat_only | responses_only

    def public_dict(self) -> Dict[str, object]:
        return {
            "name": self.name,
            "url": self.url,
            "priority": self.priority,
            "stream": self.stream,
            "rate_limit_window_secs": self.rate_limit_window_secs,
            "rate_limit_max_requests": self.rate_limit_max_requests,
            "preferred_model": self.preferred_model,
            "mode": self.mode,
        }


@dataclass
class AIUpstreamHealth:
    disabled: bool = False
    cooldown_until_epoch: float = 0.0
    quarantine_until_epoch: float = 0.0
    consecutive_failures: int = 0
    last_error: str = ""
    last_status: Optional[int] = None
    last_success_epoch: Optional[float] = None

    def available(self) -> bool:
        if self.disabled:
            return False
        now = time.time()
        if now < float(self.quarantine_until_epoch or 0.0):
            return False
        return now >= float(self.cooldown_until_epoch or 0.0)


@dataclass
class AIUpstreamPool:
    upstreams: Tuple[AIUpstream, ...]
    health: Dict[str, AIUpstreamHealth] = dataclasses.field(default_factory=dict)
    strategy: str = "priority"  # priority | round_robin
    quota_cooldown_secs: int = 300
    error_cooldown_secs: int = 30
    rr_cursor: int = 0
    rr_cursor_by_priority: Dict[int, int] = dataclasses.field(default_factory=dict)
    quota_cooldown_max_secs: int = 1800
    error_cooldown_max_secs: int = 1800

    def __post_init__(self) -> None:
        for up in self.upstreams:
            self.health.setdefault(up.name, AIUpstreamHealth())

    def list_public(self) -> List[Dict[str, object]]:
        out: List[Dict[str, object]] = []
        for up in self.upstreams:
            h = self.health.get(up.name) or AIUpstreamHealth()
            rec = dict(up.public_dict())
            rec["disabled"] = h.disabled
            rec["cooldown_until_epoch"] = h.cooldown_until_epoch
            rec["quarantine_until_epoch"] = h.quarantine_until_epoch
            rec["consecutive_failures"] = h.consecutive_failures
            rec["last_status"] = h.last_status
            out.append(rec)
        return out

    def _order_by_priority(self, upstreams: Sequence[AIUpstream], *, advance_cursor: bool) -> List[AIUpstream]:
        if not upstreams:
            return []
        groups: Dict[int, List[AIUpstream]] = {}
        for up in upstreams:
            prio = int(getattr(up, "priority", 0) or 0)
            groups.setdefault(prio, []).append(up)
        ordered: List[AIUpstream] = []
        for prio in sorted(groups.keys(), reverse=True):
            group = groups[prio]
            if len(group) <= 1:
                ordered.extend(group)
                continue
            cursor = int(self.rr_cursor_by_priority.get(prio, 0) or 0) % len(group)
            ordered.extend(group[cursor:] + group[:cursor])
            if advance_cursor:
                self.rr_cursor_by_priority[prio] = (cursor + 1) % len(group)
        return ordered

    def candidates(self, *, strategy_override: Optional[str] = None, advance_cursor: bool = True) -> List[AIUpstream]:
        if not self.upstreams:
            return []
        now = time.time()
        available: List[AIUpstream] = []
        for up in self.upstreams:
            h = self.health.get(up.name) or AIUpstreamHealth()
            if h.disabled:
                continue
            if float(h.quarantine_until_epoch or 0.0) > now:
                continue
            if float(h.cooldown_until_epoch or 0.0) > now:
                continue
            available.append(up)
        if not available:
            def sort_key(up: AIUpstream) -> Tuple[float, float]:
                h = self.health.get(up.name) or AIUpstreamHealth()
                cooldown = max(float(h.cooldown_until_epoch or 0.0), float(h.quarantine_until_epoch or 0.0))
                priority = float(getattr(up, "priority", 0) or 0)
                return (cooldown, -priority)

            ordered = sorted(list(self.upstreams), key=sort_key)
            return ordered
        strategy = str(strategy_override or self.strategy or "priority")
        if strategy != "round_robin" or len(available) <= 1:
            return self._order_by_priority(available, advance_cursor=advance_cursor)
        # Round-robin among currently available upstreams.
        start = self.rr_cursor % len(available)
        ordered = available[start:] + available[:start]
        if advance_cursor:
            self.rr_cursor = (self.rr_cursor + 1) % max(1, len(available))
        return ordered

    def mark_success(self, up: AIUpstream) -> None:
        h = self.health.setdefault(up.name, AIUpstreamHealth())
        h.consecutive_failures = 0
        h.last_error = ""
        h.last_status = 200
        h.last_success_epoch = time.time()
        h.cooldown_until_epoch = 0.0
        h.quarantine_until_epoch = 0.0

    def mark_failure(self, up: AIUpstream, *, status: Optional[int], reason: str, cooldown_secs: Optional[int] = None) -> None:
        h = self.health.setdefault(up.name, AIUpstreamHealth())
        h.consecutive_failures = int(h.consecutive_failures or 0) + 1
        h.last_error = str(reason or "")[:200]
        h.last_status = status
        cd = int(cooldown_secs or 0)
        if cd > 0:
            h.cooldown_until_epoch = max(float(h.cooldown_until_epoch or 0.0), time.time() + cd)

    def disable(self, up: AIUpstream, *, status: Optional[int], reason: str) -> None:
        h = self.health.setdefault(up.name, AIUpstreamHealth())
        h.disabled = True
        h.last_status = status
        h.last_error = str(reason or "")[:200]


def default_upstream_urls(pool: AIUpstreamPool) -> Tuple[str, ...]:
    return tuple(up.url.rstrip("/") for up in pool.upstreams if up.url)


def default_upstream_keys(pool: AIUpstreamPool) -> Tuple[str, ...]:
    return tuple(up.key for up in pool.upstreams if up.key)
