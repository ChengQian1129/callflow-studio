import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple

try:
    from PIL import Image
    import pytesseract
except ImportError:
    Image = None
    pytesseract = None

def flatten_mandatory_ie_values(nodes: Any) -> List[Dict[str, Any]]:
    values: List[Dict[str, Any]] = []

    def walk(items: Any, trail: List[str]) -> None:
        if not items:
            return
        for item in items:
            if not isinstance(item, dict):
                continue
            label = item.get('name') or item.get('id') or 'IE'
            current_path = trail + [str(label)]
            children = item.get('children') or []
            if children:
                walk(children, current_path)
                continue
            if item.get('presence') != 'M':
                continue
            raw_val = item.get('val_default')
            entry: Dict[str, Any] = {
                "key": str(label),
                "value": '' if raw_val is None else str(raw_val),
                "path": current_path,
            }
            node_id = item.get('id')
            if node_id:
                entry["node_id"] = str(node_id)
            values.append(entry)

    walk(nodes or [], [])
    return values

class AIEngine:
    def __init__(
        self,
        core_path: str,
        ai_path: Optional[str] = None,
        custom_path: Optional[str] = None,
    ):
        # Combined library: core + custom (stub layer) + ai (truth layer)
        self.messages: List[Dict[str, Any]] = []
        self._by_id: Dict[str, Dict[str, Any]] = {}
        self._idx_by_id: Dict[str, int] = {}

        self._load_data(core_path, source="core")
        if custom_path:
            self._load_data(custom_path, source="custom")
        if ai_path:
            self._load_data(ai_path, source="ai")

    def _load_data(self, path: str, source: str = "core") -> None:
        if not os.path.exists(path):
            print(f"[AIEngine] Warning: {path} not found for source={source}")
            return

        loaded_before = len(self.messages)
        try:
            with open(path, 'r', encoding='utf-8-sig') as f:
                for line in f:
                    if not line.strip():
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(obj, dict):
                        continue
                    mid = str(obj.get('id', '')).strip()
                    if not mid:
                        continue
                    if 'source' not in obj:
                        obj['source'] = source
                    if mid in self._idx_by_id:
                        # Avoid duplicating the same id in the enumeration list; preserve override semantics.
                        idx = self._idx_by_id[mid]
                        if 0 <= idx < len(self.messages):
                            self.messages[idx] = obj
                        else:
                            self._idx_by_id[mid] = len(self.messages)
                            self.messages.append(obj)
                    else:
                        self._idx_by_id[mid] = len(self.messages)
                        self.messages.append(obj)
                    self._by_id[mid] = obj
                    # Repo policy: aliases are forbidden. Fail fast so the library doesn't silently
                    # accumulate legacy compatibility baggage.
                    if "aliases" in obj:
                        strict = str(os.getenv("AI_LIBRARY_FORBID_ALIASES", "1") or "").strip() != "0"
                        if strict:
                            raise ValueError(f"forbidden top-level key 'aliases' in {path} (id={mid})")
                        obj.pop("aliases", None)
            print(f"[AIEngine] Loaded {len(self.messages) - loaded_before} messages from {path} (source={source}).")
        except Exception as e:
            print(f"[AIEngine] Error loading {path}: {e}")
            strict = str(os.getenv("AI_LIBRARY_FORBID_ALIASES", "1") or "").strip() != "0"
            if strict:
                raise

    def get_message(self, mid: str) -> Optional[Dict[str, Any]]:
        return self._by_id.get(str(mid).strip() if mid is not None else mid)

    def _guess_from_id(self, mid: str) -> Tuple[Optional[str], Optional[str], Optional[str]]:
        """
        Best-effort parse to infer protocol/from/to from an ID like A.B.C.X->Y@Rel-17
        """
        if not mid:
            return None, None, None
        proto = None
        src = None
        dst = None
        parts = str(mid).split('.')
        if len(parts) >= 2:
            proto = parts[1]
        # Handle path like ... SRC->DST@...
        if '->' in mid:
            arrow_part = mid.split('@', 1)[0]
            if '->' in arrow_part:
                src_dst = arrow_part.split('.')[-1]
                if '->' in src_dst:
                    src, dst = src_dst.split('->', 1)
        return proto, src, dst

    def detect_intent(self, message):
        """
        Determine the user's intent based on keywords.
        Returns one of: 'test_case', 'troubleshoot', 'optimize', 'general', 'handover'
        """
        m = message.lower()
        if "analyze" in m or "troubleshoot" in m:
            return "troubleshoot"
        if "optimize" in m or "ie" in m or "consistency" in m:
            return "optimize"
        # Stricter Handover detection
        if "handover" in m or "relocation" in m or "ho " in m:
            return "handover"
        if "test case" in m or "create" in m or "build" in m or "generate" in m:
            return "test_case"
        # Default fallback if they just type "paging"
        return "test_case"

    def get_system_prompt(self, intent):
        """
        Return the background system prompt for the given intent.
        """
        if intent == "test_case":
            return """You are an expert Telecom Test Engineer.
Your goal is to create a valid signaling test case based on the user's request.
1. Identify the key protocol messages required (e.g., S1AP, NAS, Diameter).
2. Arrange them in a logical chronological order.
3. Define the source and destination for each message to create a swimlane view.
4. Suggest critical IE values that must be aligned (e.g., matching IMSI, UE IDs)."""
        elif intent == "handover":
            return """You are an expert Telecom Test Engineer specializing in Mobility.
Your goal is to create a valid Handover test case.
1. Distinctly identify 'Source eNB' and 'Target eNB' (or RNC) ONLY where necessary.
2. Ensure the message flow correctly transitions between source and target nodes.
3. Define the source and destination for each message to create a precise swimlane view."""
        elif intent == "troubleshoot":
            return """You are an expert Network Troubleshooter.
Your goal is to analyze the provided signaling flow description to find faults.
1. Look for error causes, retransmissions, or timeout events.
2. Correlate messages across different interfaces if possible.
3. Provide a summary of the flow and highlight anomalies."""
        elif intent == "optimize":
            return """You are a Protocol Optimization Specialist.
Your goal is to ensure consistency of Information Elements (IEs) across a test case.
1. Identify IEs that appear in multiple messages (e.g., IMSI, GUTI, TAC).
2. Check if their values are consistent.
3. Suggest specific value overrides to fix inconsistencies."""
        else:
            return "You are a helpful assistant for Telecom specifications."

    def assemble_test_case(self, found_ids, scenario='default'):
        """
        Enrich the found IDs with source/dest info for swimlanes
        AND extract default IE values (Mandatory only) for optimization.
        Returns a structure compatible with Viewer's Case object.
        
        Args:
            found_ids: List of message IDs.
            scenario: The detected intent (e.g., 'handover').
        """
        items = []
        
        # Pre-scan to check if this is a multi-node scenario requiring differentiation
        has_multiple_enbs = False
        if scenario == 'handover':
            has_multiple_enbs = True
            
        for idx, mid in enumerate(found_ids):
            msg_obj = self.get_message(mid)
            safe_uid = (mid or f"missing_{idx}").replace('.', '_')

            if msg_obj:
                ie_tree = msg_obj.get('ie_tree', [])
                ie_values = flatten_mandatory_ie_values(ie_tree)
                
                # Determine Source and Destination
                src = msg_obj.get('from', 'Unknown')
                dst = msg_obj.get('to', 'Unknown')
                
                # AI Logic: Customize node names ONLY for multi-node scenarios (e.g. Handover)
                if has_multiple_enbs:
                    mid_upper = mid.upper()
                    
                    # MME -> eNB
                    if src == 'MME' and dst == 'eNB':
                        if 'HANDOVERCOMMAND' in mid_upper or 'HANDOVERCANCELACKNOWLEDGE' in mid_upper:
                            dst = 'Source eNB'
                        elif 'HANDOVERREQUEST' in mid_upper:
                            dst = 'Target eNB'
                        # Only rename if specifically identified; otherwise keep generic for clarity
                        # unless it's clearly part of the Target flow
                        elif 'STATUS TRANSFER' in mid_upper: 
                             dst = 'Target eNB'
                    
                    # eNB -> MME
                    elif src == 'eNB' and dst == 'MME':
                        if 'HANDOVERNOTIFY' in mid_upper or 'HANDOVERREQUESTACKNOWLEDGE' in mid_upper or 'PATHSWITCH' in mid_upper:
                            src = 'Target eNB'
                        elif 'HANDOVERREQUIRED' in mid_upper or 'HANDOVERCANCEL' in mid_upper or 'HANDOVERFAILURE' in mid_upper:
                            src = 'Source eNB'
                            
                    elif 'S1AP' in mid:
                        # For generic S1AP in a Handover scenario, we must be careful.
                        # If we can't determine, defaulting to 'Source eNB' might be safer than 'eNB' 
                        # to avoid a 3rd node appearing if the user didn't intend it.
                        # But let's be conservative.
                        pass

                summary = msg_obj.get('doc', {}).get('summary_en', '') or msg_obj.get('doc', {}).get('comment_md', '') or ''
                trimmed_summary = (summary[:100] + "...") if summary else ""

                items.append({
                    "uid": f"msg_{idx}_{safe_uid}",
                    "id": mid, 
                    "message_id": mid,
                    "src": src, 
                    "dst": dst, 
                    "protocol": msg_obj.get('protocol', ''),
                    "summary": trimmed_summary,
                    "ie_values": ie_values,
                    "source": msg_obj.get('source', 'core'),
                    "doc_status": msg_obj.get('doc', {}).get('status', 'rich'),
                })
            else:
                # Fallback stub: keep the step visible even if we lack truth data
                guessed_proto, guessed_src, guessed_dst = self._guess_from_id(mid)
                items.append({
                    "uid": f"msg_{idx}_{safe_uid}",
                    "id": mid,
                    "message_id": mid,
                    "src": guessed_src or "Unknown",
                    "dst": guessed_dst or "Unknown",
                    "protocol": guessed_proto or "",
                    "summary": "",
                    "ie_values": [],
                    "source": "ai_stub",
                    "doc_status": "stub",
                })
        return items

    def process_image(self, image_path):
        """
        Extract signaling hints from an image (via OCR if available) and map to messages.
        """
        detected_text, scenario = self.extract_image_context(image_path)
        if not detected_text:
            return []
        found_ids = self.pick_ids_from_prompt(detected_text)
        return self.assemble_test_case(found_ids, scenario=scenario)

    def extract_image_context(self, image_path):
        detected_text = ""
        if Image and pytesseract:
            try:
                with Image.open(image_path) as img:
                    detected_text = pytesseract.image_to_string(img)
            except Exception as exc:
                print(f"OCR failed: {exc}")
        if not detected_text or not detected_text.strip():
            detected_text = self._fallback_image_text(image_path)
        scenario = "handover" if "handover" in detected_text.lower() or "x2ap" in detected_text.lower() else "test_case"
        return detected_text, scenario

    def _fallback_image_text(self, image_path):
        name = os.path.splitext(os.path.basename(image_path))[0]
        tokens = re.split(r'[^a-z0-9]+', name.lower())
        meaningful = [t for t in tokens if t]
        if meaningful:
            return " ".join(meaningful)
        return "attach request authentication request security mode command"

    def get_supported_ids(self, limit=800):
        ids = []
        for msg in self.messages:
            mid = str(msg.get('id', '')).strip()
            if mid:
                ids.append(mid)
            if len(ids) >= limit:
                break
        return ids

    def pick_ids_from_prompt(self, prompt, limit=20):
        """
        Logic EXACTLY referenced from viewer's ai_harness.py:
        Selects candidate message IDs based on token matching in IDs only.
        """
        p = (prompt or '').lower()
        toks = [t for t in re.split(r'[^a-z0-9]+', p) if t]
        scored = []
        
        for msg in self.messages:
            mid = str(msg.get('id', ''))
            # STRICT: Only search in ID string, not name or description
            il = mid.lower()
            
            sc = 0
            for t in toks:
                if t and t in il:
                    sc += 2
            
            # Domain-specific boosters (referenced from viewer)
            if 'paging' in p and 'paging' in il:
                sc += 3
            if 'service' in p and 'service' in il:
                sc += 2
            if re.search(r'(attach|registration)', p) and re.search(r'(attach|registration)', il):
                sc += 3
            if re.search(r'(diameter|http|sip|sgsap|n1|nas)', p) and re.search(r'(diameter|http|sip|sgsap|n1|nas)', il):
                sc += 1
                
            scored.append((mid, sc))
        
        scored.sort(key=lambda x: -x[1])
        # Filter strictly > 0 score, else fallback (logic from ai_harness)
        res = [i for i, s in scored if s > 0]
        if not res:
            # Fallback to first few IDs if no match
            res = [str(m.get('id')) for m in self.messages[:min(8, len(self.messages))]]
            
        return res[:limit]

    def validate_ids(self, generated, allowed, min_n=4, max_n=40):
        """
        Logic referenced from viewer's ai_harness.py:
        Validate that generated IDs are within the allowed list.
        """
        aset = set(allowed)
        uniq = []
        for i in generated:
            si = str(i)
            if si in aset and si not in uniq:
                uniq.append(si)
        ok_len = min_n <= len(uniq) <= max_n
        return {
            'ok': ok_len and len(uniq) >= min_n,
            'used_ids': uniq,
            'missing_in_truth': [i for i in generated if str(i) not in aset],
            'count': len(uniq)
        }

    def mock_llm_select(self, prompt, candidates):
        """
        Simulate the LLM selection step.
        In a real scenario, this would call OpenAI with:
        System: You are a 5GC signaling expert...
        User: prompt
        User: supported_message_ids: [candidates]
        """
        # For now, just return the top candidates as the "selected" ones.
        # This preserves the "Keyword Search -> LLM" architecture even if LLM is mocked.
        return candidates[:10] 



    def optimize_ie(self, case_json):
        """
        Logic referenced from viewer's mock_ai_server.py:
        Analyze consistency and return suggestions.
        """
        items = case_json.get('items') or []
        suggestions = []
        seen_ies = {}
        
        for it in items:
            kvs = it.get('ie_values') or []
            for kv in kvs:
                k = kv.get('key')
                v = kv.get('value')
                if not k: continue
                
                if k in seen_ies:
                    if seen_ies[k] != v:
                        # Inconsistency found
                        suggestions.append({
                            "uid": it.get('uid'),
                            "message_id": it.get('message_id'),
                            "overrides": {k: seen_ies[k]},
                            "reason": f"Value '{v}' inconsistent with previous '{seen_ies[k]}'"
                        })
                else:
                    seen_ies[k] = v

        return {
            "suggestions": suggestions,
            "conflicts": [],
            "alignments": {}
        }
