// The public build shares the case catalog and public case reader.
export interface AatLocalTrace {
  source_object_id?: string;
  capture_id: string;
  pcap_sha256: string;
}

export interface AatCaseStudy {
  source_object_id?: string;
  source_name?: string;
  source_member_sha256?: string;
  status?: string;
  signaling_flow_reproduced?: boolean;
  display_name?: string;
  local_trace: AatLocalTrace;
}
