import re
from typing import Any, Dict, List, Optional, Tuple

"""
Helpers for parsing and validating message_id strings.
Constraints are intentionally simple string checks to run synchronously
before writing AI-generated stubs to disk.
"""

# === Message naming canonicalization ===
#
# Goal: keep the `message` segment in message_id stable and consistent across the library.
# We treat style-only differences (hyphen/underscore/space/case) as the SAME identity.
# Protocol exceptions:
# - SIP responses: canonical message MUST be "<status>_<METHOD>" (phrase is not part of identity).
# - HTTP/SBI: canonical message is built from interface + operation + (method/status) when available.


_KNOWN_MSG_WORDS = [
    # Common telecom / 3GPP message tokens (kept intentionally broad).
    "REQUEST",
    "RESPONSE",
    "COMMAND",
    "COMPLETE",
    "ACCEPT",
    "REJECT",
    "INDICATION",
    "CONFIRM",
    "NOTIFICATION",
    "TRANSFER",
    "SETUP",
    "RELEASE",
    "MODIFICATION",
    "ESTABLISHMENT",
    "TERMINATION",
    "UPDATE",
    "CREATE",
    "DELETE",
    "AUTHENTICATION",
    "SECURITY",
    "REGISTRATION",
    "ATTACH",
    "DETACH",
    "PAGING",
    "INITIAL",
    "DOWNLINK",
    "UPLINK",
    "TRANSPORT",
    "MESSAGE",
    "SESSION",
    "CONTEXT",
    "RESOURCE",
    "BEARER",
    "POLICY",
    "SM",
    "PDU",
    "UE",
    "AMF",
    "MME",
    "SMF",
    "UPF",
]
_KNOWN_MSG_WORDS_SORTED = sorted(set(_KNOWN_MSG_WORDS), key=len, reverse=True)
_HTTP_VERBS = {"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"}


def _split_all_caps_by_known_words(s: str) -> List[str]:
    """
    Split a long ALL-CAPS token into known trailing words.
    Example: "PDUSESSIONESTABLISHMENTREQUEST" -> ["PDU", "SESSION", "ESTABLISHMENT", "REQUEST"].
    """
    raw = str(s or "").strip()
    if not raw or not raw.isupper() or not raw.isalpha():
        return [raw] if raw else []
    remaining = raw
    out_rev: List[str] = []
    # Greedy suffix splitting.
    for _ in range(12):
        matched = False
        for w in _KNOWN_MSG_WORDS_SORTED:
            if remaining.endswith(w) and len(remaining) > len(w):
                out_rev.append(w)
                remaining = remaining[: -len(w)]
                matched = True
                break
        if not matched:
            break
    if remaining:
        out_rev.append(remaining)
    return list(reversed(out_rev))


def _word_tokens(text: str) -> List[str]:
    raw = str(text or "").strip()
    if not raw:
        return []
    # Convert separators to spaces.
    raw = re.sub(r"[^A-Za-z0-9]+", " ", raw).strip()
    if not raw:
        return []
    tokens: List[str] = []
    for seg in raw.split():
        # Split CamelCase + numbers reasonably.
        parts = re.findall(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+", seg)
        for p in parts:
            if p.isupper() and len(p) >= 6 and p.isalpha():
                tokens.extend(_split_all_caps_by_known_words(p))
            else:
                tokens.append(p)
    return [t for t in tokens if t]


def _pascalize(tokens: List[str]) -> str:
    out = ""
    for tok in tokens:
        t = str(tok or "").strip()
        if not t:
            continue
        if t.isdigit():
            out += t
            continue
        if t.upper() == "USER":
            out += "User"
            continue
        # Preserve acronyms and digit-containing spec tokens (e.g., UE, AMF, PDU, 5GS).
        if t.upper() == t and (len(t) <= 4 or any(ch.isdigit() for ch in t)):
            out += t.upper()
            continue
        out += t[:1].upper() + t[1:].lower()
    return out


def _normalize_message_name_pascal(val: Optional[str]) -> Optional[str]:
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    return _pascalize(_word_tokens(s)) or None


def _is_http_interface_token(seg: str) -> bool:
    s = str(seg or "").strip()
    if not s or "_" not in s:
        return False
    # Typical 3GPP SBI interface names: Nsmf_PDUSession, Namf_Communication, Npcf_SMPolicyControl, ...
    return bool(re.fullmatch(r"N[A-Za-z0-9]+_[A-Za-z0-9]+", s))


def _normalize_message_segment_httpish(message: str) -> Optional[str]:
    """
    Best-effort normalizer for HTTP/SBI message tokens when only the ID string is available.
    Keeps interface-like segments (e.g., Nsmf_PDUSession) intact; normalizes other segments.
    """
    s = str(message or "").strip()
    if not s:
        return None
    segments = [seg for seg in s.split(".") if seg]
    out: List[str] = []
    for seg in segments:
        if seg.isdigit():
            out.append(seg)
            continue
        up = seg.upper()
        if up in _HTTP_VERBS:
            out.append(up)
            continue
        if _is_http_interface_token(seg):
            out.append(seg)
            continue
        norm = _normalize_message_name_pascal(seg) or _normalize_message_segment(seg) or seg
        out.append(norm)
    return ".".join(out) if out else None


def _canonical_message_from_payload(*, proto_upper: str, payload: Dict[str, Any], fallback: Optional[str]) -> Optional[str]:
    """
    Produce a protocol-aware canonical message token for the message_id.
    """
    proto = str(proto_upper or "").strip().upper()
    if not proto:
        return _normalize_message_name_pascal(fallback)

    if proto == "SIP":
        sip = payload.get("sip") if isinstance(payload.get("sip"), dict) else {}
        sip_method = str(sip.get("method") or "").strip().upper()
        sip_status = str(sip.get("status") or "").strip()
        cseq_method = str(sip.get("cseq_method") or sip.get("cseqMethod") or "").strip().upper()
        if sip_method:
            return _normalize_message_segment(sip_method) or sip_method
        if sip_status:
            # Drop phrases like "OK" and enforce <status>_<METHOD>.
            known_methods = {
                "INVITE",
                "BYE",
                "ACK",
                "PRACK",
                "REGISTER",
                "OPTIONS",
                "CANCEL",
                "UPDATE",
                "SUBSCRIBE",
                "NOTIFY",
                "MESSAGE",
                "INFO",
            }
            tail = str(cseq_method or "").strip().upper()
            if not tail and isinstance(fallback, str) and fallback.strip():
                tail2 = re.split(r"[._-]+", fallback.strip())[-1].upper()
                tail = tail2 if tail2 in known_methods else ""
            if tail:
                return _normalize_message_segment(f"{sip_status}_{tail}") or f"{sip_status}_{tail}"
        return _normalize_message_segment(fallback) if fallback else None

    if proto == "HTTP/SBI":
        interface = str(payload.get("interface") or "").strip()
        operation = str(payload.get("operation") or "").strip()
        http = payload.get("http") if isinstance(payload.get("http"), dict) else {}
        method = str(http.get("method") or "").strip().upper()
        status = str(http.get("status") or "").strip()
        ptype = str(payload.get("type") or "").strip().lower()
        verb = ""
        if "request" in ptype:
            verb = method or ""
        elif "response" in ptype or "reject" in ptype or "error" in ptype or "fail" in ptype:
            verb = status or ""
        else:
            verb = method or status or ""
        # Normalize operation to stable PascalCase; keep interface as 3GPP token (often includes underscore).
        op_norm = _normalize_message_name_pascal(operation) if operation else None
        base_parts = [p for p in (interface, op_norm or operation) if p]
        base = ".".join(base_parts) if base_parts else ""
        if base and verb:
            return f"{base}.{verb}"
        return base or (_normalize_message_segment_httpish(fallback or "") if fallback else None)

    if proto == "PFCP":
        # IMPORTANT:
        # - `message_id` must use the spec-defined message name (e.g. SessionEstablishmentRequest).
        # - `pfcp_msg_type` (or pfcp.message_type/message_type_code) is validation-only and MUST NOT
        #   drive/overwrite the message_id.
        name = _first_str(payload.get("message"), fallback)
        return _normalize_message_name_pascal(name) if name else None

    if proto in ("GTPV2-C", "GTPV1-C"):
        # IMPORTANT:
        # - `message_id` must use the spec-defined message name (e.g. CreateSessionRequest).
        # - `gtp.message_type` is supplied by stubs/clients and is used for validation only.
        # Therefore, do NOT derive/overwrite the message segment from gtp.message_type.
        name = _first_str(payload.get("message"), fallback)
        return _normalize_message_name_pascal(name) if name else None

    if proto in ("NAS-5GS", "NAS-5G", "NAS-EPS"):
        return _normalize_message_name_pascal(_first_str(payload.get("message"), fallback))

    # Default: normalize to PascalCase and preserve digits/acronyms.
    return _normalize_message_name_pascal(_first_str(payload.get("message"), fallback))

# Minimal protocol -> allowed node names (can be extended gradually). Mix of strict (IMS/core) and access nodes.
PROTOCOL_NODE_WHITELIST: Dict[str, List[str]] = {
    "NGAP": ["gNB", "gNB-CU", "gNB-DU", "AMF", "SMF", "UPF", "UE", "Source eNB", "Target eNB"],
    "S1AP": ["eNB", "MME", "Source eNB", "Target eNB"],
    "NAS-5GS": ["UE", "AMF"],
    "NAS-EPS": ["UE", "MME"],
    # Diameter peers kept conservative per 3GPP EPC/IMS usage
    "DIAMETER": ["MME", "HSS", "PCRF", "OCS", "DRA", "DEA", "EIR", "SGW-C", "PGW-C", "AAA", "S-CSCF", "P-CSCF", "I-CSCF"],
    "SIP": ["UE", "P-CSCF", "S-CSCF", "I-CSCF", "AS", "E-CSCF", "MGCF", "BGCF", "MRFC", "MRFP", "SBC", "IP-SM-GW", "SIP-AS", "SMSC"],
    "HTTP/SBI": [
        "AMF", "SMF", "UPF", "PCF", "CHF", "UDM", "UDR", "AUSF", "NEF", "NRF", "NSSF", "BSF",
        "AF", "UDSF", "SCP", "SEPP", "NWDAF", "LMF", "GMLC", "SMSF", "EIR",
    ],
    "IMS": ["UE", "P-CSCF", "S-CSCF", "I-CSCF", "BGCF", "MGCF", "AS", "HSS", "E-CSCF", "MRFC", "MRFP", "SBC", "IP-SM-GW", "SIP-AS", "SMSC"],
    "RADIUS": ["AAA", "ePDG", "UE"],
    "PFCP": ["SMF", "UPF", "SGW-C", "PGW-C", "MME", "gNB", "eNB"],
    # Control-plane only: we do not model pure "GTP" or GTP-U in signaling flows.
    "GTPv2-C": ["SGW-C", "PGW-C", "SMF", "MME", "AMF"],
    "GTPv1-C": ["SGSN", "GGSN"],
    "SGsAP": ["MME", "MSC", "VLR"],
    "MAP": ["HLR", "VLR", "MSC", "SMSC", "SGSN", "GGSN"],
    "RANAP": ["RNC", "SGSN", "MSC"],
    "BSSAP": ["BSC", "MSC", "VLR"],
    "BSSGP": ["BSC", "SGSN"],
    "NS": ["BSC", "SGSN"],
    "NAS-5G": ["UE", "AMF"],
    "ISUP": ["MSC", "MGCF", "BGCF", "SBC"],
    "MGCP": ["MGC", "MGW"],
    "H248": ["MGCF", "MGW"],
    "SMPP": ["SMSC", "IP-SM-GW", "SMSF", "UE"],
    "PMIPv6_S2a": ["UE", "ePDG", "PGW-C"],
    "PMIPv6_S2b": ["UE", "TWAG", "PGW-C"],
}

# GTP message type dictionaries (small, extend over time).
# Used ONLY for validating gtp.message_type against the message name (never for rewriting ids).
_GTPV2C_TYPE_TO_NAME: Dict[int, str] = {
    # TS 29.274 (subset)
    1: "EchoRequest",
    2: "EchoResponse",
    3: "VersionNotSupportedIndication",
    32: "CreateSessionRequest",
    33: "CreateSessionResponse",
    34: "ModifyBearerRequest",
    35: "ModifyBearerResponse",
    36: "DeleteSessionRequest",
    37: "DeleteSessionResponse",
}

_GTPV1C_TYPE_TO_NAME: Dict[int, str] = {
    # TS 29.060 (subset)
    1: "EchoRequest",
    2: "EchoResponse",
    3: "VersionNotSupported",
    16: "CreatePDPContextRequest",
    17: "CreatePDPContextResponse",
    18: "UpdatePDPContextRequest",
    19: "UpdatePDPContextResponse",
    20: "DeletePDPContextRequest",
    21: "DeletePDPContextResponse",
}

def _pfcp_msg_type_to_message_name(pfcp_type: Any) -> Optional[str]:
    """
    Best-effort derive a spec-like PFCP message name from pfcp_msg_type strings such as:
      - PFCP_SESSION_ESTABLISHMENT_REQUEST -> SessionEstablishmentRequest
      - PFCP-SESSION-ESTABLISHMENT-REQUEST -> SessionEstablishmentRequest
    Returns None for numeric codes (validation-only; no mapping table here).
    """
    s = str(pfcp_type or "").strip()
    if not s:
        return None
    if s.isdigit():
        return None
    s2 = re.sub(r"^PFCP[._-]+", "", s, flags=re.IGNORECASE).strip()
    tokens = _word_tokens(s2)
    if tokens and str(tokens[0]).strip().upper() == "PFCP":
        tokens = tokens[1:]
    norm = _pascalize(tokens) if tokens else None
    return norm or _normalize_message_name_pascal(s2) or None


def _gtp_message_type_to_name(proto_upper: str, message_type: int) -> Optional[str]:
    proto = str(proto_upper or "").strip().upper()
    if proto == "GTPV2-C":
        return _GTPV2C_TYPE_TO_NAME.get(int(message_type))
    if proto == "GTPV1-C":
        return _GTPV1C_TYPE_TO_NAME.get(int(message_type))
    return None


def _gtp_expected_message_type(proto_upper: str, message_name: str) -> Optional[int]:
    proto = str(proto_upper or "").strip().upper()
    msg = _normalize_message_name_pascal(str(message_name or "").strip())
    if not msg:
        return None
    if proto == "GTPV2-C":
        inv = {v: k for k, v in _GTPV2C_TYPE_TO_NAME.items()}
        return inv.get(msg)
    if proto == "GTPV1-C":
        inv = {v: k for k, v in _GTPV1C_TYPE_TO_NAME.items()}
        return inv.get(msg)
    return None

# Disallowed / legacy aliases and their preferred replacements
LEGACY_NODE_REPLACEMENTS = {
    "SGW": "SGW-C",
    "PGW": "PGW-C",
    "SERVER": None,
    "CLIENT": None,
}


def parse_message_id(mid: str) -> Optional[Dict[str, str]]:
    """
    Parse <FAMILY>.<PROTOCOL>.<MESSAGE>.<FROM>-><TO>@<REL>
    Returns dict or None if format not matched.
    """
    if not mid:
        return None
    pattern = re.compile(
        r"^(?P<family>[^.]+)\.(?P<protocol>[^.]+)\.(?P<message>.+)\.(?P<src>[^.]+)->(?P<dst>[^@]+)@(?P<release>.+)$"
    )
    m = pattern.match(mid)
    if not m:
        return None
    return {k: v for k, v in m.groupdict().items()}


def format_message_id(parts: Dict[str, str]) -> str:
    return (
        f"{parts.get('family')}.{parts.get('protocol')}.{parts.get('message')}."
        f"{parts.get('src')}->{parts.get('dst')}@{parts.get('release')}"
    )


def normalize_node_name(name: str, protocol: Optional[str] = None) -> Tuple[str, List[str]]:
    """
    Apply simple replacements for legacy names like SGW/PGW.
    Returns (normalized_name, warnings).
    """
    warnings: List[str] = []
    raw = (name or "").strip()
    if not raw:
        return raw, ["empty node name"]
    upper = raw.upper()
    if upper in LEGACY_NODE_REPLACEMENTS:
        replacement = LEGACY_NODE_REPLACEMENTS[upper]
        if replacement:
            warnings.append(f"node '{raw}' normalized to '{replacement}'")
            return replacement, warnings
        warnings.append(f"node '{raw}' is not allowed")
        return raw, warnings
    # If protocol has a known whitelist, adopt canonical casing when matched case-insensitively
    if protocol and protocol in PROTOCOL_NODE_WHITELIST:
        allowed = PROTOCOL_NODE_WHITELIST[protocol]
        lower_map = {entry.lower(): entry for entry in allowed}
        canonical = lower_map.get(raw.lower())
        if canonical and canonical != raw:
            warnings.append(f"node '{raw}' normalized to '{canonical}'")
            return canonical, warnings
    # Keep original casing for readability
    return raw, warnings


# === Protocol-aware validation helpers (grounded to truth-generator rules) ===

# Allowed family sets per protocol (strong check when payload present)
PROTOCOL_FAMILIES: Dict[str, List[str]] = {
    "HTTP/SBI": ["5GC"],
    "PFCP": ["5GC"],
    "NGAP": ["5GC"],
    "NAS-5GS": ["5GC"],
    "NAS-5G": ["5GC"],
    "RRC": ["5GC"],
    "S1AP": ["EPC"],
    "NAS-EPS": ["EPC"],
    "RRC-LTE": ["EPC"],
    "GTPv2-C": ["EPC", "5GC"],
    "DIAMETER": ["EPC", "IMS"],
    "DIAMETER-Cx": ["IMS", "EPC"],
    "DIAMETER-Gx": ["EPC", "IMS"],
    "DIAMETER-Gy": ["EPC", "IMS"],
    "DIAMETER-Rx": ["EPC", "IMS"],
    "DIAMETER-S6b": ["EPC", "IMS"],
    "DIAMETER-SWx": ["EPC", "IMS"],
    "DIAMETER-Sh": ["IMS", "EPC"],
    "DIAMETER-Zh": ["EPC", "IMS"],
    "DIAMETER-S13": ["EPC", "IMS"],
    "DIAMETER-Ro": ["EPC", "IMS"],
    "DIAMETER-SLg": ["EPC", "IMS"],
    "DIAMETER-S6c": ["EPC", "IMS"],
    "SIP": ["IMS"],
    "SGsAP": ["EPC"],
    "GTPv1-C": ["EPC"],
    "RANAP": ["EPC"],
    "BSSAP": ["EPC"],
    "MAP": ["EPC"],
    # Non-3GPP access protocols that exist in the legacy library.
    "RADIUS": ["Non3GPP"],
    "IKEv2": ["Non3GPP"],
    "BSSGP": ["EPC"],
    "NS": ["EPC"],
    "PMIPv6_S2a": ["Non3GPP", "EPC", "5GC"],
    "PMIPv6_S2b": ["Non3GPP", "EPC", "5GC"],
    # Voice/SMS interworking (kept permissive; tighten once real routing/catalog exists)
    "ISUP": ["IMS", "EPC"],
    "MGCP": ["IMS", "EPC"],
    "H248": ["IMS", "EPC"],
    "SMPP": ["IMS", "EPC", "Non3GPP"],
}

PROTOCOL_ID_PATTERNS: Dict[str, str] = {
    "HTTP/SBI": r"^(?:[A-Za-z0-9]+)\.HTTP/SBI\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "PFCP": r"^(?:[A-Za-z0-9]+)\.PFCP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "NGAP": r"^(?:[A-Za-z0-9]+)\.NGAP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "S1AP": r"^(?:[A-Za-z0-9]+)\.S1AP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "RRC": r"^(?:[A-Za-z0-9]+)\.RRC\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "RRC-LTE": r"^(?:[A-Za-z0-9]+)\.RRC-LTE\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "NAS-5GS": r"^(?:[A-Za-z0-9]+)\.NAS-5GS\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "NAS-5G": r"^(?:[A-Za-z0-9]+)\.NAS-5G\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "NAS-EPS": r"^(?:[A-Za-z0-9]+)\.NAS-EPS\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "GTPv2-C": r"^(?:[A-Za-z0-9]+)\.GTPv2-C\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "GTPv1-C": r"^(?:[A-Za-z0-9]+)\.GTPv1-C\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER": r"^(?:[A-Za-z0-9]+)\.DIAMETER\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Cx": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Cx\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Gx": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Gx\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Gy": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Gy\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Rx": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Rx\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-S6b": r"^(?:[A-Za-z0-9]+)\.DIAMETER-S6b\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-SWx": r"^(?:[A-Za-z0-9]+)\.DIAMETER-SWx\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Sh": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Sh\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Zh": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Zh\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-S13": r"^(?:[A-Za-z0-9]+)\.DIAMETER-S13\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-Ro": r"^(?:[A-Za-z0-9]+)\.DIAMETER-Ro\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-SLg": r"^(?:[A-Za-z0-9]+)\.DIAMETER-SLg\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "DIAMETER-S6c": r"^(?:[A-Za-z0-9]+)\.DIAMETER-S6c\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "SIP": r"^(?:[A-Za-z0-9]+)\.SIP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "SGsAP": r"^(?:[A-Za-z0-9]+)\.SGsAP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "RANAP": r"^(?:[A-Za-z0-9]+)\.RANAP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "BSSAP": r"^(?:[A-Za-z0-9]+)\.BSSAP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "BSSGP": r"^(?:[A-Za-z0-9]+)\.BSSGP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "NS": r"^(?:[A-Za-z0-9]+)\.NS\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "MAP": r"^(?:[A-Za-z0-9]+)\.MAP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "RADIUS": r"^(?:[A-Za-z0-9]+)\.RADIUS\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "IKEv2": r"^(?:[A-Za-z0-9]+)\.IKEv2\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "PMIPv6_S2a": r"^(?:[A-Za-z0-9]+)\.PMIPv6_S2a\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "PMIPv6_S2b": r"^(?:[A-Za-z0-9]+)\.PMIPv6_S2b\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "ISUP": r"^(?:[A-Za-z0-9]+)\.ISUP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "MGCP": r"^(?:[A-Za-z0-9]+)\.MGCP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "H248": r"^(?:[A-Za-z0-9]+)\.H248\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
    "SMPP": r"^(?:[A-Za-z0-9]+)\.SMPP\.[A-Za-z0-9_.-]+\.[A-Za-z0-9-]+->[A-Za-z0-9-]+@(AI-STUB|Rel-[A-Za-z0-9]+)$",
}


def _get(payload: Dict[str, Any], path: str) -> Any:
    cur: Any = payload
    for part in path.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def validate_message_id(
    mid: str,
    payload: Optional[Dict[str, Any]] = None,
) -> Dict[str, object]:
    """
    Protocol-aware validator used before registering AI stubs.
    Returns {'ok': bool, 'errors': [...], 'warnings': [...], 'normalized_id': str|None, 'parts': dict|None}
    """
    base = _validate_basic_id(mid)
    errors: List[str] = list(base["errors"])
    warnings: List[str] = list(base["warnings"])
    parts = base["parts"]
    normalized_id = base["normalized_id"]

    if not parts:
        return {"ok": False, "errors": errors, "warnings": warnings, "normalized_id": normalized_id, "parts": parts}

    proto = parts.get("protocol")
    family = parts.get("family")

    # Protocol-specific ID regex (closest to truth generator patterns)
    pid = PROTOCOL_ID_PATTERNS.get(proto or "")
    candidate_id = normalized_id or mid
    if pid and not re.match(pid, candidate_id):
        errors.append(f"id pattern mismatch for protocol {proto}")

    # Family alignment to protocol
    allowed_families = PROTOCOL_FAMILIES.get(proto or "")
    if allowed_families and family not in allowed_families:
        errors.append(f"family '{family}' not allowed for protocol {proto} (allowed: {', '.join(allowed_families)})")

    if payload and isinstance(payload, dict):
        # Cross-check release consistency when provided
        rel_from_id = parts.get("release")
        rel_field = str(payload.get("release") or "").strip() if payload.get("release") else None
        if rel_from_id and rel_field and rel_from_id != rel_field:
            errors.append(f"release mismatch: id={rel_from_id} vs field={rel_field}")
        # Enforce family/protocol consistency when payload provides them.
        payload_proto = str(payload.get("protocol") or "").strip()
        if payload_proto and proto and payload_proto.upper() != str(proto).upper():
            errors.append(f"protocol mismatch: id={proto} vs field={payload_proto}")
        payload_family = str(payload.get("family") or "").strip()
        if payload_family and family and payload_family.upper() != str(family).upper():
            errors.append(f"family mismatch: id={family} vs field={payload_family}")

        # Protocol required fields
        proto_upper = proto or ""
        ptype = str(payload.get("type") or "").lower()
        if proto_upper == "HTTP/SBI":
            http_section = payload.get("http") if isinstance(payload.get("http"), dict) else {}
            http_method = _get(payload, "http.method") or http_section.get("method")
            http_status = (
                _get(payload, "http.status")
                or http_section.get("status")
                or http_section.get("statusCode")
                or http_section.get("status_code")
            )
            if not payload.get("interface"):
                errors.append("HTTP/SBI missing interface")
            if not payload.get("operation"):
                errors.append("HTTP/SBI missing operation")

            if "request" in ptype:
                if not http_method:
                    errors.append("HTTP/SBI request requires http.method")
            elif ("response" in ptype) or ("reject" in ptype) or ("error" in ptype) or ("fail" in ptype):
                if not http_status:
                    errors.append("HTTP/SBI response/reject requires http.status")
            else:
                if not (http_method or http_status):
                    errors.append("HTTP/SBI requires http.method or http.status")
        elif proto_upper == "DIAMETER":
            if _get(payload, "diameter.command_code") is None or _get(payload, "diameter.app_id") is None:
                errors.append("DIAMETER requires diameter.command_code and diameter.app_id")
        elif proto_upper == "SIP":
            if not (_get(payload, "sip.method") or _get(payload, "sip.status")):
                errors.append("SIP requires sip.method (request) or sip.status (response)")
            else:
                # SIP response naming must be specific enough to identify the transaction.
                # Status-only names like "200-OK" are ambiguous (e.g. 200 OK to INVITE vs BYE).
                try:
                    sip = payload.get("sip") if isinstance(payload.get("sip"), dict) else {}
                    sip_method = str(sip.get("method") or "").strip().upper()
                    sip_status = str(sip.get("status") or "").strip()
                    cseq_method = str(
                        sip.get("cseq_method")
                        or sip.get("cseqMethod")
                        or sip.get("cseq_method_name")
                        or sip.get("cseqMethodName")
                        or ""
                    ).strip().upper()
                    msg_segment = str(parts.get("message") or "").strip()

                    known_methods = {
                        "INVITE",
                        "BYE",
                        "ACK",
                        "PRACK",
                        "REGISTER",
                        "OPTIONS",
                        "CANCEL",
                        "UPDATE",
                        "SUBSCRIBE",
                        "NOTIFY",
                        "MESSAGE",
                        "INFO",
                    }

                    def _method_from_message_segment(seg: str) -> str:
                        if not seg:
                            return ""
                        # Split by common separators and take the last token as the method discriminator.
                        tail = re.split(r"[._-]+", seg.strip())[-1].upper()
                        return tail if tail in known_methods else ""

                    msg_method = _method_from_message_segment(msg_segment)

                    def _status_from_message_segment(seg: str) -> str:
                        if not seg:
                            return ""
                        m = re.match(r"^\s*(\d{3})(?:[._-].*|$)", seg.strip())
                        return m.group(1) if m else ""

                    msg_status = _status_from_message_segment(msg_segment)

                    if sip_status and not (cseq_method or msg_method):
                        errors.append(
                            "SIP response is ambiguous: include the transaction method, e.g. message='200_OK_INVITE' "
                            "or set sip.cseq_method='INVITE' (status-only like '200-OK' is not allowed)"
                        )
                    if sip_status and msg_segment and not msg_status:
                        errors.append("SIP response message must start with the status code, e.g. '200_INVITE'")
                    if sip_status and msg_status and msg_status != sip_status:
                        errors.append(f"SIP response status mismatch: sip.status={sip_status} vs message prefix={msg_status}")
                    if cseq_method and msg_method and cseq_method != msg_method:
                        errors.append(f"SIP response method mismatch: sip.cseq_method={cseq_method} vs message suffix={msg_method}")
                    if cseq_method and not msg_method:
                        errors.append("SIP response must include method in message name suffix when sip.cseq_method is set")
                    payload_msg = str(payload.get("message") or "").strip()
                    if sip_method:
                        if msg_segment and sip_method != msg_segment.upper():
                            # Requests should be named by method to avoid drift like "SIP-INVITE" or "INVITE-request".
                            errors.append(
                                f"SIP request message should equal sip.method (got id.message='{msg_segment}' method='{sip_method}')"
                            )
                        if payload_msg and sip_method != payload_msg.upper():
                            errors.append(
                                f"SIP request message should equal sip.method (got payload.message='{payload_msg}' method='{sip_method}')"
                            )
                except Exception:
                    # If parsing fails, keep the basic validation result.
                    pass
        elif proto_upper in ("PFCP",):
            pfcp_type = (
                _get(payload, "pfcp_msg_type")
                or _get(payload, "pfcp.message_type")
                or _get(payload, "pfcp.message_type_code")
                or _get(payload, "pfcp.msg_type")
                or _get(payload, "pfcp.msgType")
                or _get(payload, "pfcp.messageType")
            )
            if not pfcp_type:
                errors.append("PFCP requires pfcp_msg_type")
        elif proto_upper in ("GTPv2-C",):
            if not _get(payload, "gtp.message_type"):
                errors.append(f"{proto_upper} requires gtp.message_type")
        elif proto_upper == "GTPv1-C":
            if not _get(payload, "gtp.message_type"):
                errors.append("GTPv1-C requires gtp.message_type")
        elif proto_upper in (
            "NGAP",
            "S1AP",
            "RRC",
            "RRC-LTE",
            "NAS-5GS",
            "NAS-5G",
            "NAS-EPS",
            "SGSAP",
            "RANAP",
            "BSSAP",
            "BSSGP",
            "NS",
            "MAP",
            "RADIUS",
            "IKEV2",
            "PMIPV6_S2A",
            "PMIPV6_S2B",
            "ISUP",
            "MGCP",
            "H248",
            "SMPP",
        ):
            if not payload.get("message") and not payload.get("operation"):
                errors.append(f"{proto_upper} requires message/operation name")

        # Canonicalize message token deterministically (prevents style-only duplicates).
        try:
            canon = _canonical_message_from_payload(proto_upper=str(proto_upper), payload=payload, fallback=str(parts.get("message") or ""))
        except Exception:
            canon = None
        if canon and str(parts.get("message") or "").strip() and canon != str(parts.get("message") or "").strip():
            warnings.append(f"message '{parts.get('message')}' normalized to '{canon}'")
            parts["message"] = canon
            normalized_id = format_message_id(parts)

        if proto_upper == "PFCP":
            msg_seg = str(parts.get("message") or "").strip()
            if re.fullmatch(r"MsgType\d+", msg_seg, flags=re.IGNORECASE):
                errors.append(f"PFCP message name must be spec-defined (e.g. SessionEstablishmentRequest), not '{msg_seg}'")
            pfcp_type = (
                _get(payload, "pfcp_msg_type")
                or _get(payload, "pfcp.message_type")
                or _get(payload, "pfcp.message_type_code")
                or _get(payload, "pfcp.msg_type")
                or _get(payload, "pfcp.msgType")
                or _get(payload, "pfcp.messageType")
            )
            msg_norm = _normalize_message_name_pascal(msg_seg)
            expected = _pfcp_msg_type_to_message_name(pfcp_type)
            if expected and msg_norm and expected != msg_norm:
                errors.append(f"PFCP message/name mismatch: message='{msg_norm}' vs pfcp_msg_type='{pfcp_type}'")

        # Protocol-specific identity constraints for GTP: message_type is validation-only and must
        # not be encoded as a MsgTypeXX message name.
        if proto_upper in ("GTPv2-C", "GTPv1-C"):
            msg_seg = str(parts.get("message") or "").strip()
            if re.fullmatch(r"MsgType\d+", msg_seg, flags=re.IGNORECASE):
                errors.append(f"{proto_upper} message name must be spec-defined (e.g. CreateSessionRequest), not '{msg_seg}'")
            gtp_raw = _get(payload, "gtp.message_type")
            gtp_s = str(gtp_raw or "").strip()
            msg_norm = _normalize_message_name_pascal(msg_seg)
            if gtp_s.isdigit() and msg_norm:
                expected = _gtp_expected_message_type(proto_upper, msg_norm)
                if expected is not None and int(gtp_s) != int(expected):
                    mapped = _gtp_message_type_to_name(proto_upper, int(gtp_s))
                    hint = f" (type {gtp_s} maps to {mapped})" if mapped else ""
                    errors.append(f"{proto_upper} message_type mismatch: message='{msg_norm}' expects {expected} but got {gtp_s}{hint}")
            elif gtp_s and not gtp_s.isdigit() and msg_norm:
                type_name = _normalize_message_name_pascal(gtp_s)
                if type_name and type_name != msg_norm:
                    errors.append(f"{proto_upper} message_type/name mismatch: message='{msg_norm}' vs gtp.message_type='{gtp_s}'")

        # Enforce FROM/TO consistency when payload has from/to
        src = payload.get("from")
        dst = payload.get("to")
        if src and parts.get("src") and str(src).lower() != str(parts["src"]).lower():
            errors.append(f"from '{src}' does not match id '{parts['src']}'")
        if dst and parts.get("dst") and str(dst).lower() != str(parts["dst"]).lower():
            errors.append(f"to '{dst}' does not match id '{parts['dst']}'")

    ok = not errors
    return {"ok": ok, "errors": errors, "warnings": warnings, "normalized_id": normalized_id, "parts": parts}


def _validate_basic_id(mid: str) -> Dict[str, object]:
    """
    Original lightweight validator kept for internal use.
    """
    errors: List[str] = []
    warnings: List[str] = []

    parts = parse_message_id(mid)
    if not parts:
        return {"ok": False, "errors": ["format must be <FAMILY>.<PROTOCOL>.<MESSAGE>.<FROM>-><TO>@<REL>"], "warnings": [], "normalized_id": None, "parts": None}

    # Canonicalize legacy protocol spellings in IDs to reduce downstream ambiguity.
    proto = str(parts.get("protocol") or "").strip()
    if proto.upper() == "GTPV2C":
        parts["protocol"] = "GTPv2-C"
        warnings.append("protocol 'GTPv2C' normalized to 'GTPv2-C'")

    proto_upper = str(parts.get("protocol") or "").strip().upper()
    msg0 = str(parts.get("message") or "").strip()
    if msg0:
        msg_norm: Optional[str] = None
        if proto_upper in ("NAS-5GS", "NAS-5G", "NAS-EPS"):
            msg_norm = _normalize_nas_message_name(parts.get("message"))
        elif proto_upper == "HTTP/SBI":
            msg_norm = _normalize_message_segment_httpish(msg0)
        elif proto_upper not in ("SIP",):
            msg_norm = _normalize_message_name_pascal(msg0)
        if msg_norm and msg_norm != msg0:
            warnings.append(f"message '{msg0}' normalized to '{msg_norm}'")
            parts["message"] = msg_norm

    # We intentionally do NOT accept generic "GTP" as a protocol in IDs.
    if proto_upper == "GTP":
        errors.append("protocol 'GTP' is not supported; use 'GTPv1-C' or 'GTPv2-C'")

    # Enforce message name style (allow dots/underscores; truth generator uses mixed case)
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", parts["message"]):
        errors.append("message segment should use letters/digits/._- only")

    # Normalize nodes
    src_norm, src_warn = normalize_node_name(parts["src"], parts.get("protocol"))
    dst_norm, dst_warn = normalize_node_name(parts["dst"], parts.get("protocol"))
    warnings.extend(src_warn)
    warnings.extend(dst_warn)
    parts["src"] = src_norm
    parts["dst"] = dst_norm

    # Protocol-specific whitelist (soft)
    proto = parts["protocol"]
    if proto in PROTOCOL_NODE_WHITELIST:
        allowed = PROTOCOL_NODE_WHITELIST[proto]
        lower_allowed = {v.lower() for v in allowed}
        if parts["src"].lower() not in lower_allowed:
            warnings.append(f"src '{parts['src']}' not in known {proto} node list")
        if parts["dst"].lower() not in lower_allowed:
            warnings.append(f"dst '{parts['dst']}' not in known {proto} node list")

    normalized_id = format_message_id(parts)
    return {"ok": not errors, "errors": errors, "warnings": warnings, "normalized_id": normalized_id, "parts": parts}


def _first_str(*values: Any) -> Optional[str]:
    for value in values:
        if value is None:
            continue
        text = str(value).strip()
        if text:
            return text
    return None


def _normalize_message_segment(val: Optional[str]) -> Optional[str]:
    """
    Normalize a value into an ID-safe segment.
    Allowed characters: letters/digits/._-
    """
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    # Common cleanup for LLM outputs: spaces, slashes, punctuation.
    s = re.sub(r"\s+", "-", s)
    s = s.replace("/", "-")
    s = re.sub(r"[^A-Za-z0-9_.-]+", "-", s)
    s = re.sub(r"-{2,}", "-", s).strip("-")
    return s or None


def _normalize_nas_message_name(val: Optional[str]) -> Optional[str]:
    """
    Deterministically normalize NAS message names to a stable canonical form.

    Historically we used UPPER_SNAKE for NAS, but this made the library inconsistent
    across protocols. We now normalize NAS message names to the same PascalCase
    convention used by other protocols (while preserving acronyms like PDU/UE).
    """
    return _normalize_message_name_pascal(val)


def _normalize_http_status(val: Optional[str]) -> Optional[str]:
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    # Accept "200 OK" and similar; keep the numeric code.
    m = re.match(r"^(\d{3})\b", s)
    if m:
        return m.group(1)
    return _normalize_message_segment(s)


def _normalize_protocol(raw: Optional[str], key: Dict[str, Any]) -> Optional[str]:
    """
    Normalize common protocol aliases from LLM outputs to canonical names.
    Returns possibly-updated protocol string.
    """
    if raw is None:
        return None
    proto = str(raw).strip()
    if not proto:
        return None
    up = proto.upper()
    alias_map = {
        "SBI": "HTTP/SBI",
        "HTTP-SBI": "HTTP/SBI",
        "HTTPSBI": "HTTP/SBI",
        "NAS-5G": "NAS-5GS",
        "NAS5G": "NAS-5GS",
        "NAS5GS": "NAS-5GS",
        "GTPV2C": "GTPv2-C",
        "GTPV2": "GTPv2-C",
        "GTPV1": "GTPv1-C",
        "GTP1": "GTPv1-C",
    }
    if up in alias_map:
        return alias_map[up]
    if up in ("GTP", "GTP-C", "GTPC"):
        # Disambiguate best-effort based on nodes. If ambiguous, default to v2-C to
        # avoid silently creating a generic protocol family.
        src = _first_str(key.get("from"), key.get("srcNode"), key.get("src"), key.get("source"))
        dst = _first_str(key.get("to"), key.get("dstNode"), key.get("dst"), key.get("target"))
        nodes = {str(src or "").strip().upper(), str(dst or "").strip().upper()}
        if "SGSN" in nodes or "GGSN" in nodes:
            return "GTPv1-C"
        return "GTPv2-C"
    http_block = key.get("http") if isinstance(key.get("http"), dict) else {}
    if up in ("HTTP", "SBI") and (http_block or key.get("interface") or key.get("operation") or key.get("service")):
        return "HTTP/SBI"
    return proto


def _default_family(proto: Optional[str], provided: Optional[str]) -> str:
    if provided and provided.strip():
        return provided.strip()
    allowed = PROTOCOL_FAMILIES.get(proto or "")
    if allowed:
        return allowed[0]
    return "5GC"


def _apply_nas_logical_endpoints(*, proto_upper: str, src: Optional[str], dst: Optional[str]) -> Tuple[Optional[str], Optional[str], List[str]]:
    """
    Enforce "logical endpoint" semantics for NAS.

    - NAS-5GS (and NAS-5G alias): UE <-> AMF
    - NAS-EPS: UE <-> MME

    If a NAS key uses a transport/relay node (e.g. gNB/eNB) on the non-UE side, we deterministically
    normalize it to the correct logical peer (AMF/MME) and record a warning. If the endpoints do not
    contain UE at all, this is not repairable and we raise.
    """
    warnings: List[str] = []
    if not src or not dst:
        return src, dst, warnings

    src_raw = str(src).strip()
    dst_raw = str(dst).strip()
    if not src_raw or not dst_raw:
        return src, dst, warnings

    src_low = src_raw.lower()
    dst_low = dst_raw.lower()

    if proto_upper in ("NAS-5GS", "NAS-5G"):
        if src_low == "ue" and dst_low not in ("amf", "ue"):
            warnings.append(f"NAS-5GS logical endpoints: dst '{dst_raw}' normalized to 'AMF'")
            dst_raw = "AMF"
            dst_low = "amf"
        elif dst_low == "ue" and src_low not in ("amf", "ue"):
            warnings.append(f"NAS-5GS logical endpoints: src '{src_raw}' normalized to 'AMF'")
            src_raw = "AMF"
            src_low = "amf"
        if {src_raw.upper(), dst_raw.upper()} != {"UE", "AMF"}:
            raise ValueError("node not allowed for NAS-5GS: endpoints must be UE<->AMF (logical endpoints)")
        # Canonical casing
        return ("UE" if src_low == "ue" else "AMF"), ("UE" if dst_low == "ue" else "AMF"), warnings

    if proto_upper == "NAS-EPS":
        if src_low == "ue" and dst_low not in ("mme", "ue"):
            warnings.append(f"NAS-EPS logical endpoints: dst '{dst_raw}' normalized to 'MME'")
            dst_raw = "MME"
            dst_low = "mme"
        elif dst_low == "ue" and src_low not in ("mme", "ue"):
            warnings.append(f"NAS-EPS logical endpoints: src '{src_raw}' normalized to 'MME'")
            src_raw = "MME"
            src_low = "mme"
        if {src_raw.upper(), dst_raw.upper()} != {"UE", "MME"}:
            raise ValueError("node not allowed for NAS-EPS: endpoints must be UE<->MME (logical endpoints)")
        return ("UE" if src_low == "ue" else "MME"), ("UE" if dst_low == "ue" else "MME"), warnings

    return src, dst, warnings


def build_message_id_from_key(key: Dict[str, Any]) -> Dict[str, Any]:
    """
    Construct a canonical message_id + validation payload from a structured message_key.
    Returns {'message_id': str, 'validation': {...}, 'payload': {...}, 'parts': {...}}.
    """
    if not isinstance(key, dict):
        raise ValueError("message_key must be a dict")

    http_block_raw = key.get("http")
    http_block = http_block_raw if isinstance(http_block_raw, dict) else {}
    proto = _first_str(key.get("protocol"), key.get("proto"))
    proto = _normalize_protocol(proto, key)
    proto_upper = (proto or "").upper()
    if not proto_upper:
        raise ValueError("protocol is required in message_key")
    # Disambiguate NAS shorthand when possible; otherwise force clarification.
    if proto_upper == "NAS":
        family_hint = _first_str(key.get("family"), key.get("domain"))
        fam_up = family_hint.upper() if family_hint else ""
        if fam_up == "EPC":
            proto = "NAS-EPS"
            proto_upper = "NAS-EPS"
        elif fam_up == "5GC":
            proto = "NAS-5GS"
            proto_upper = "NAS-5GS"
        else:
            raise ValueError("protocol 'NAS' is ambiguous; use 'NAS-5GS' or 'NAS-EPS'")
    supported_upper = {k.upper() for k in set(PROTOCOL_FAMILIES.keys()).union(PROTOCOL_ID_PATTERNS.keys())}
    if proto_upper not in supported_upper:
        raise ValueError(f"unsupported protocol '{proto}'")
    interface = _normalize_message_segment(_first_str(key.get("interface"), http_block.get("interface")))
    operation = _normalize_message_segment(_first_str(key.get("operation"), http_block.get("operation")))
    # Keep as a fallback only; protocol-aware canonicalization runs later once payload blocks are assembled.
    message = _normalize_message_segment(_first_str(key.get("message"), operation))
    if proto_upper in ("NAS-5GS", "NAS-5G", "NAS-EPS"):
        message = _normalize_nas_message_name(message)
    msg_type = _first_str(key.get("type"), key.get("message_type"))
    http_method = _normalize_message_segment(_first_str(
        key.get("http.method"),
        key.get("http_method"),
        key.get("method"),
        http_block.get("method"),
    ))
    http_status = _normalize_http_status(_first_str(
        key.get("http.status"),
        key.get("http_status"),
        key.get("httpStatus"),
        key.get("http_status_code"),
        key.get("httpStatusCode"),
        http_block.get("status"),
        http_block.get("statusCode"),
        http_block.get("status_code"),
    ))
    uri_template = _first_str(
        key.get("http_uri_template"),
        key.get("http.uri_template"),
        key.get("http.uri"),
        key.get("uri_template"),
        http_block.get("uri_template") or http_block.get("uri"),
        http_block.get("uri"),
    )

    if proto_upper == "HTTP/SBI":
        # Infer a missing operation from common message patterns like "Nsmf_PDUSession_CreateSMContext[.POST]".
        if not operation and interface and message:
            base = str(message).split(".", 1)[0]
            if base.startswith(f"{interface}_"):
                operation = _normalize_message_segment(base[len(interface) + 1 :]) or operation
            elif base.startswith(f"{interface}."):
                operation = _normalize_message_segment(base[len(interface) + 1 :]) or operation

    family = _default_family(proto, _first_str(key.get("family"), key.get("domain")))
    release = _first_str(key.get("release"), key.get("rel")) or "Rel-AI"
    src = _first_str(key.get("from"), key.get("srcNode"), key.get("src"), key.get("source"))
    dst = _first_str(key.get("to"), key.get("dstNode"), key.get("dst"), key.get("target"))
    src, dst, endpoint_warnings = _apply_nas_logical_endpoints(proto_upper=proto_upper, src=src, dst=dst)

    payload: Dict[str, Any] = {
        "family": family,
        "protocol": proto,
        "message": message,
        "type": msg_type,
        "from": src,
        "to": dst,
        "release": release,
    }

    if proto_upper == "HTTP/SBI":
        if interface:
            payload["interface"] = interface
        if operation:
            payload["operation"] = operation
        payload.setdefault("http", {})
        if http_method:
            payload["http"]["method"] = http_method
        if http_status:
            payload["http"]["status"] = http_status
        if uri_template:
            payload["http"]["uri"] = uri_template
    elif proto_upper == "PFCP":
        pfcp_block = key.get("pfcp") if isinstance(key.get("pfcp"), dict) else {}
        pfcp_msg_type = _first_str(
            key.get("pfcp_msg_type"),
            key.get("pfcp_message_type"),
            key.get("pfcp.message_type"),
            key.get("pfcp.messageType"),
            pfcp_block.get("message_type"),
            pfcp_block.get("msg_type"),
            pfcp_block.get("msgType"),
            pfcp_block.get("messageType"),
            pfcp_block.get("message_type_code"),
        )
        payload["pfcp_msg_type"] = pfcp_msg_type
        if pfcp_block:
            payload["pfcp"] = dict(pfcp_block)
            if pfcp_msg_type and "message_type" not in payload["pfcp"]:
                payload["pfcp"]["message_type"] = pfcp_msg_type
    elif proto_upper in ("GTPV2-C", "GTPV1-C"):
        gtp_block = key.get("gtp") if isinstance(key.get("gtp"), dict) else {}
        gtp_msg_type = _first_str(
            key.get("gtp_message_type"),
            key.get("gtp_msg_type"),
            key.get("gtp.message_type"),
            key.get("gtp.messageType"),
            gtp_block.get("message_type"),
            gtp_block.get("messageType"),
        )
        gtp_msg_type = _normalize_message_segment(gtp_msg_type)
        payload.setdefault("gtp", {})
        payload["gtp"]["message_type"] = gtp_msg_type
        if gtp_block:
            payload["gtp"].update({k: v for k, v in gtp_block.items() if k not in payload["gtp"]})
    elif proto_upper == "DIAMETER":
        diameter_block = key.get("diameter") if isinstance(key.get("diameter"), dict) else {}
        command_code = _first_str(
            key.get("diameter_command_code"),
            diameter_block.get("command_code"),
            diameter_block.get("commandCode"),
        )
        app_id = _first_str(
            key.get("diameter_app_id"),
            diameter_block.get("app_id"),
            diameter_block.get("appId"),
            diameter_block.get("application_id"),
        )
        payload.setdefault("diameter", {})
        payload["diameter"]["command_code"] = command_code
        payload["diameter"]["app_id"] = app_id
        if diameter_block:
            payload["diameter"].update({k: v for k, v in diameter_block.items() if k not in payload["diameter"]})
    elif proto_upper == "SIP":
        sip_block = key.get("sip") if isinstance(key.get("sip"), dict) else {}
        sip_method = _first_str(
            key.get("sip_method"),
            sip_block.get("method"),
            sip_block.get("request_method"),
        )
        sip_status = _first_str(
            key.get("sip_status"),
            sip_block.get("status"),
            sip_block.get("code"),
        )
        sip_cseq_method = _first_str(
            key.get("sip_cseq_method"),
            key.get("sip.cseq_method"),
            sip_block.get("cseq_method"),
            sip_block.get("cseqMethod"),
            sip_block.get("cseq_method_name"),
            sip_block.get("cseqMethodName"),
        )
        payload.setdefault("sip", {})
        payload["sip"]["method"] = sip_method
        payload["sip"]["status"] = sip_status
        if sip_cseq_method:
            payload["sip"]["cseq_method"] = sip_cseq_method
        if sip_block:
            payload["sip"].update({k: v for k, v in sip_block.items() if k not in payload["sip"]})

        known_methods = {
            "INVITE",
            "BYE",
            "ACK",
            "PRACK",
            "REGISTER",
            "OPTIONS",
            "CANCEL",
            "UPDATE",
            "SUBSCRIBE",
            "NOTIFY",
            "MESSAGE",
            "INFO",
        }

        def _method_from_message(seg: Optional[str]) -> str:
            if not seg:
                return ""
            tail = re.split(r"[._-]+", str(seg).strip())[-1].upper()
            return tail if tail in known_methods else ""

        # Canonicalization:
        # - SIP Request: message MUST equal sip.method
        # - SIP Response: canonical message MUST be "<status>_<METHOD>" (phrase is not part of identity)
        if sip_method:
            payload["sip"]["method"] = str(sip_method).strip().upper()
        elif sip_status:
            tx_method = str(sip_cseq_method or "").strip().upper() or _method_from_message(message)
            if tx_method:
                payload["sip"]["cseq_method"] = tx_method

    # Apply canonical message token (protocol-aware) to both payload and id parts.
    canon_message = _canonical_message_from_payload(proto_upper=str(proto_upper), payload=payload, fallback=message)
    if canon_message:
        payload["message"] = canon_message
        message = canon_message

    format_parts = {
        "family": family or "5GC",
        "protocol": proto or "UNKNOWN",
        "message": message or "UNKNOWN",
        "src": src or "UnknownSrc",
        "dst": dst or "UnknownDst",
        "release": release,
    }

    mid = format_message_id(format_parts)
    validation = validate_message_id(mid, payload)
    if endpoint_warnings and isinstance(validation, dict):
        existing = validation.get("warnings")
        if isinstance(existing, list):
            validation["warnings"] = list(existing) + list(endpoint_warnings)
        else:
            validation["warnings"] = list(endpoint_warnings)
    normalized_id = validation.get("normalized_id") or mid

    # Align payload endpoints with any normalization applied while parsing/validating the ID.
    # Example: SGW -> SGW-C; we want the returned payload to match the returned message_id.
    parts = validation.get("parts") if isinstance(validation, dict) else None
    if isinstance(parts, dict):
        if parts.get("src"):
            payload["from"] = parts["src"]
        if parts.get("dst"):
            payload["to"] = parts["dst"]
        # Re-validate after normalizing endpoints so callers can rely on a consistent payload+id pair.
        validation = validate_message_id(normalized_id, payload)
        if endpoint_warnings and isinstance(validation, dict):
            existing = validation.get("warnings")
            if isinstance(existing, list):
                validation["warnings"] = list(existing) + list(endpoint_warnings)
            else:
                validation["warnings"] = list(endpoint_warnings)

    return {
        "message_id": normalized_id,
        "validation": validation,
        "payload": payload,
        "parts": {**format_parts, **(validation.get("parts") or {})},
    }
