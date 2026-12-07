import type { MessageKey } from './ai';

export type IEValueType = 'text' | 'hex' | 'enum' | 'boolean' | 'number';
export type IETruthBasis = 'normative_source' | 'protocol_knowledge' | 'structural_position' | 'unknown';
export type IETruthConfidence = 'low' | 'medium' | 'high';

export interface IETruthEvidence {
  basis: IETruthBasis;
  confidence: IETruthConfidence;
  status: 'available' | 'unavailable';
  sourceHasSemanticText?: boolean;
  semanticReviewStatus?: 'reviewed' | 'not_reviewed';
  scope?: 'ie_definition' | 'message_definition' | 'unavailable';
  reference?: string;
  documentVersion?: string;
  sourceFile?: string;
  sourceSha256?: string;
}

export type TruthFactDimension = 'meaning' | 'message_role' | 'trigger' | 'effect';
export type IETruthFactFamilyName =
  | 'presence' | 'meaning' | 'type_domain' | 'message_role'
  | 'value_owner' | 'value_source' | 'production_mechanism';
export type TruthFactDisposition = 'proven' | 'not_applicable' | 'open' | 'ambiguous' | 'unsupported' | 'conflicted';

export interface TruthFactNormativeReference {
  standard: string;
  document_version: string;
  release: string;
  section: string;
  anchor?: string;
  source_file: string;
  source_sha256: string;
}

export interface TruthFactEvidence {
  source_snapshot_id: string;
  source_sha256: string;
  locator: Record<string, string | number>;
  excerpt: string;
  excerpt_sha256: string;
  normative_reference?: TruthFactNormativeReference;
  /** Pinned implementation evidence; never presented as a normative standard. */
  implementation_reference?: {
    title: string;
    revision: string;
    source_file: string;
    source_sha256: string;
    canonical_url: string;
    line_start: number;
    line_end: number;
  };
}

export interface TruthFactClaim {
  claim_id: string;
  value?: unknown;
  raw_value?: unknown;
  scope?: 'occurrence' | 'definition' | 'behavior';
  dimension?: TruthFactDimension;
  disposition: TruthFactDisposition;
  evidence?: TruthFactEvidence[];
  reason?: string;
}

export interface TruthFactFamily {
  disposition: TruthFactDisposition;
  claims: TruthFactClaim[];
  rule_id?: string;
  reason?: string;
}

export interface IETruthFacts {
  truth_contract_version: '1.1';
  occurrence: {
    occurrence_id: string;
    canonical_definition_id: string;
    source_row_id: string;
    parent_occurrence_id?: string | null;
    path: string[];
  };
  fact_families: Record<IETruthFactFamilyName, TruthFactFamily>;
}

export interface MessageTruthFacts {
  truth_contract_version: '1.1';
  message_id: string;
  claims: Array<TruthFactClaim & { dimension: TruthFactDimension }>;
}

export interface IEBase {
  id: string;
  label: string;
  displayLabel?: string; // Human-readable label resolved from Truth without replacing the captured decoder label.
  mandatory?: boolean; // Display red asterisk
  presence?: string; // Source presence code, including conditional (C) and optional (O).
  presenceCondition?: string;
  definitionOrder?: number; // Original order within the source definition table.
  definitionType?: string;
  occurs?: string;
  description?: string; // Truth explanation
  decoderDescription?: string; // Capture decoder metadata, kept separate from Truth
  descriptionSource?: 'truth'; // Explicit provenance when the decoder supplied no description.
  truthEvidence?: IETruthEvidence;
  truthFacts?: IETruthFacts;
  /** Zero-based position for a JSON array element in a decoded payload tree. */
  arrayIndex?: number;
  truthAliases?: string[]; // Protocol names used by captured decoders for this IE.
  ieDefinitionReference?: PrimaryRef; // Field-level specification clause, separate from the message procedure.
  ieDefinitionReferences?: PrimaryRef[]; // Structured field citations from the matched message definition.
  truthReference?: PrimaryRef; // Standard reference for a nested protocol Truth definition.
  paramOrigin?: string; // HOW/WHERE FROM: data source and production mechanism
  configChain?: { lt_gui: string; dallas_config: string; runtime_field: string }; // Layer 2 trace
}

export interface IELeaf extends IEBase {
  type: 'leaf';
  valueType: IEValueType;
  value: string | number | boolean;
  options?: { label: string; value: string | number }[]; // For enums
  displayValue?: string; // What to show if different from raw value (e.g. "Supported(1)")
  valuePresentation?: 'literal'; // Preserve source text instead of inferring a byte display.
  placeholder?: string; // Optional hint (e.g. constraints.example) when no default value exists
  valueSource?: 'default' | 'user' | 'ai';
  isReadOnly?: boolean;
}

export interface IEContainer extends IEBase {
  type: 'container';
  children: IENode[];
    /** Exact decoder subtree already readable under this carrier IE; full decode retains both observations. */
    readingAliasOf?: string;
  isList?: boolean; // If true, can add/remove children
  isExpanded?: boolean;
}

export type IENode = IELeaf | IEContainer;

// --- Test Step Types ---

export type StepType = 'message' | 'generic';

export interface StepBase {
    id: string;
    type: StepType;
    stepNumber: number;
    procedureInstanceId?: string;
    procedureTitle?: string;
    procedureSource?: 'ai' | 'public' | 'custom' | 'shelf' | 'unknown';
    compiled_context_id?: string;
    compiled_context_generation_id?: string;
    compiled_occurrence_id?: string;
    compiled_source_step_id?: string;
    compiled_truth_profile?: 'canonical' | 'dallas_baseline';
    compiled_context_authority?: 'derived_stage_g' | 'operational_implementation';
    compiled_knowledge_stage?: 'dallas_bootstrap' | 'normative_complete';
    compiled_operational_authority?: 'pinned_dallas_source' | 'applicable_standards';
}

export type PrimaryRef = {
    ts?: string;
    section?: string;
    clause?: string;
    version?: string;
    document_version?: string;
    version_kind?: string;
    release?: string;
    source_release?: string;
    source_file?: string;
    source_sha256?: string;
    ref?: string;
};

export type CapturedMessageTruthContext = {
    protocol: string;
    messageName: string;
    messageId?: string;
    source: string;
    target: string;
    primary_ref?: PrimaryRef;
};

type CaptureParticipantWitness = {
    id: string; label: string; frame: number; messageId: string;
};

type CaptureObservedSocket = { label: string; transport: string; fieldIds: string[]; carrier?: boolean };

export type CapturedRadioBearer = {
    direction: 'uplink' | 'downlink' | 'unknown';
    scope?: string;
    ueId?: string;
    bearerType?: 'SRB' | 'DRB';
    bearerId?: string;
    sn?: number;
    ackSn?: number;
    nackSn?: number[];
    firstMissingCount?: number;
    repeated?: boolean;
};

export interface MessageStep extends StepBase {
    /** Remains on the target after the author removes an accepted suggestion. */
    appliedDescriptionIds?: string[];
    /** Author skips for this message's private capture and decode revision. */
    skippedCaptureDescriptions?: { candidateId: string; proposalSha256: string }[];
    /** Disposition of a ranked suggestion in one private capture review. */
    captureFocusDecisions?: { receiptId: string; candidateId: string; noteId?: string }[];
    readingGroup?: { title: string; memberIds: string[] };
    /** Scenario-view routing only; capture retains the original recorded evidence. */
    previewRouting?: { originalStepId: string; source: string; target: string; leg: 'incoming' | 'outgoing' };
    /** Optional build-flow route overlay for captured messages; raw endpoints remain unchanged. */
    scenarioRoutingOverride?: { source?: string; target?: string; from_role?: string; to_role?: string };
    capture?: {
        captureId: string;
        /** Owner-scoped uploaded source; separate from lab-run and library identity. */
        assetId?: string;
        decodeRevision?: string;
        radioBearer?: CapturedRadioBearer;
        fileFormat?: 'pcap' | 'pcapng';
        sourcePcapScope?: 'original';
        packetLocations?: Array<{ frame: number; timeEpoch: string; interfaceId: string; interfaceName: string; encapsulationType: string; sectionNumber?: string }>;
        rotationSources?: Array<{ part: number; filename: string; frames: number[]; format: 'pcap' | 'pcapng'; sha256: string; url: string }>;
        messageIds: string[];
        frames: number[];
        /** PDML observation identity and optional byte-bound enclosing carrier, within this capture. */
        decoderOccurrence?: { id: string; byteOffset?: number; byteLength?: number; carrierId?: string };
        relativeTime: number | null;
        f1Evidence?: {
            sourceFile: string; decodedPdmlSha256: string;
            frameByteOffset: number; frameByteLength: number;
            frameSha256: string; f1PayloadSha256: string;
        };
        macEvidence?: {
            sourceFile: string;
            sourceSha256: string;
            originalFrame: number;
            derivedFile: string;
            derivedSha256: string;
            derivedFrame: number;
            timeBasis: string;
            decodedPdmlSha256?: string;
            syntheticTransport: boolean;
        };
        evidenceBasis?: string;
        /** Original case flow anchors; independent of library Truth matching. */
        sourceCaseRefs?: Array<{
            sourceName: string; sourceObjectId: string; ordinal: number; name: string;
            matchKind: 'signaling_flow_anchor'; strictIEStatus: string;
        }>;
        /** Reviewed learning-flow scope; the full decoded trace remains available. */
        trainingScope?: {
            ruleset: string;
            classification: 'main_flow' | 'evidence_only';
            reason: string;
            evidence: string[];
        };
        /** Exact same-run instrumentation receipt correlated with this HTTP pair. */
        localObservation?: { receiptRef: string; sourceStep?: number | null; action?: string; summary: string };
        /** Decoded NAS on this exact physical carrier; does not assert radio forwarding. */
        decodedNas?: { protocol: string; messageName: string; decodeStatus: 'decoded' | 'undecoded' };
        /** Separately decoded, hash-bound NAS buffer; original protected decode remains intact. */
        nasSemantic?: {
            protocol: 'NAS-5GS'; messageName: string; decodeStatus: 'decoded';
            derivation: {
                kind: 'audited_nea0' | 'audited_authenticated_nas'; frame: number; count: number; direction: number; algorithm: string;
                ngapFrame?: number; rrcFrame?: number; readingReviewSha256?: string;
                wireSha256: string; plainSha256: string; macVerification: 'retained_audit';
                reportRef: string; reportSha256: string; executionSha256: string;
                decodedPdmlSha256: string; pcapSha256: string; auditScope: string;
            };
        };
        logEvidence?: {
            file: string;
            lineStart: number;
            lineEnd: number;
            fileSha256: string;
            excerptSha256: string;
        };
        fields: IENode[];
        /** Exact decoded roots for this occurrence; full decode retains its complete frame envelopes. */
        readingFieldIds?: string[];
        templateFieldIds?: string[];
        templateMatches?: Array<{
            rule: number; frame: number; title: string; fieldId: string;
            hidden: boolean; bookmark: boolean; style: string; category?: string;
            parameters: Array<{ text: string; fieldIds: string[] }>;
            remarks: Array<{ text: string; fieldIds: string[] }>;
            endpoints?: Array<{ text: string; fieldIds: string[] }>;
        }>;
        nodeParticipants?: Record<'source' | 'target', {
            id: string; label: string; role?: string | null; status: 'observed' | 'declared' | 'unresolved';
            reason?: string;
            evidence?: {
                basis: string; messageId: string; frame: number; peerFrame?: number; fieldId?: string;
                downlink?: { messageId: string; frame: number; peerFrame: number; fieldId: string };
            } | null;
            roleEvidence?: { basis: string; messageId: string; frame: number; peerFrame?: number;
                downlink?: { messageId: string; frame: number; peerFrame: number; fieldId: string } };
            observedIdentity?: { host: string; realm: string };
            procedureRole?: { name: string; fieldId: string };
            observedSocket?: CaptureObservedSocket;
            observedNodeId?: { value: string; fieldId: string; messageId: string; frame: number; kind?: 'Global eNB ID' | 'Global NG-RAN Node ID' };
            declaration?: { filename: string; sha256: string; id: string };
        }>;
        icmpQueryPeer?: { messageId: string; frame: number; kind: 'request' | 'reply' };
        sctpAddressChangePeer?: { messageId: string; frame: number; kind: 'request' | 'reply' };
        icmpQuotedEndpoints?: Record<'source' | 'target', { address: string; fieldId: string }>;
        sipParticipants?: {
            caller?: string; callee?: string;
            forwarder?: { received: CaptureParticipantWitness; sent: CaptureParticipantWitness };
            responseSender?: CaptureParticipantWitness & { status: string; socket?: CaptureObservedSocket };
            responseReceiver?: CaptureParticipantWitness & { socket: CaptureObservedSocket };
            cancelledRequest?: { messageId: string; frame: number };
            cancelHop?: { source: CaptureObservedSocket; target: CaptureObservedSocket };
            requestHop?: { source: CaptureObservedSocket; target: CaptureObservedSocket };
        };
        sipDiagnostic?: {
            function: string;
            origin?: { sender: string; frame: number };
        };
        /** Load decoded fields when this message is opened, keeping long traces light. */
        detailUrl?: string;
        detailLayers?: { id: string; label: string; url: string; aliasesCarrier: boolean }[];
        http?: { kind: 'request' | 'response' | 'unknown'; method?: string; status?: string; path?: string };
        /** Decoder evidence retained by lazy indexes; absent body hash means unknown, not empty. */
        relayEvidence?: { requestId?: string; responseId?: string; bodySha256?: string; senderTimestamp?: string; userAgent?: string; targetApiRoot?: string };
        encapsulation?: string;
        via?: string;
        delegatedDiscovery?: {
            requester: string; targetNf: string; service: string; selectedEndpoint: string;
            consumerFrames: number[]; queryFrames: number[]; responseFrames: number[]; forwardedFrames: number[];
        };
        /** Captured roles retained when discovery is displayed on behalf of its consumer. */
        discoveryProjection?: { source: string; target: string };
        /** Original proxy legs behind a logical NF-to-NF presentation. */
        scpRelay?: { hops: Array<{
            source: string; target: string; messageIds: string[]; frames: number[];
            relativeTime: number | null; transport: string;
            srcIp: string; dstIp: string; srcPort: string; dstPort: string;
            detailUrl?: string;
        }> };
        /** Logical N1 NAS decoded from this exact NGAP carrier frame; raw endpoints stay physical. */
        embeddedNas?: {
            messageId: string;
            messageName: string;
            source: string;
            target: string;
            pduSha256: string;
            correlationBasis?: 'unique_same_capture_pdu_hash';
        };
        /** Byte-bound NAS-EPS decode associated with its captured S1AP carrier. */
        foldedNas?: {
            messageId?: string;
            messageName: string;
            direction: 'uplink' | 'downlink';
            nodes?: string[];
            decoderOccurrenceId?: string;
            carrierOccurrenceId?: string;
            projectionVerified?: boolean;
            frame: number;
        };
        /** Actual NAS bytes carried by this captured RRC transmission. */
        radioNas?: {
            messageName: string;
            pduSha256: string;
            decodeStatus: 'decoded_rrc' | 'matched_ngap' | 'undecoded';
            ngapStepId?: string;
            correlationBasis?: 'unique_same_capture_pdu_hash';
        };
        accessContext?: {
            ue: string; ranUeId: string; identityFrame: number; domain?: 'pcap';
        } | {
            ue: string; ranUeId: string; amfUeId?: string; identityFrame: number;
            domain: 'qualified_runtime_pcap'; runtimeActorId: string;
            correlationBasis: 'qualified_process_socket_and_same_context_byte_equal_radio_ngap_anchor';
        } | {
            ue: string; domain: 'native_lte_rrc'; ran: string; rnti: number; actorEpoch: string;
            ranUeId?: never; identityFrame?: never;
        };
        nativeRadio?: {
            ueLog: { path: string; sha256: string }; ranLog: { path: string; sha256: string };
            ueLine: number; ranLine: number; transmittedAt: number; receivedAt: number;
            pduHex: string; pduSha256: string;
        };
        transport: string;
        srcIp: string;
        dstIp: string;
        srcPort: string;
        dstPort: string;
        mappingStatus: string;
        warnings: string[];
        pcapSha256: string | null;
        /** Evidence source metadata for bounded/non-PCAP observations. */
        evidenceKind?: string;
        evidenceRef?: string;
        evidenceSha256?: string;
        /** Original packet file used for the displayed frame locators. */
        sourcePcapUrl?: string;
        /** Optional merged multi-interface capture for the same execution. */
        completePcapUrl?: string;
        completePcapSha256?: string;
        /** Optional ordering hint for merged original/local trace previews. */
        timelinePosition?: number;
    };
    type: 'message';
    protocol: string; // e.g., "NGAP/NAS-5GS"
    messageName: string; // e.g., "Downlink NAS Transport/Authentication request"
    direction: 'uplink' | 'downlink' | 'unknown'; // Unknown for unqualified captured participants.
    source: string;
    target: string;
    messageId?: string;
    messageKey?: MessageKey;
    message_key?: MessageKey;
    aliases?: string[];
    librarySource?: 'core' | 'ai' | 'ai_stub' | 'custom';
    docStatus?: 'stub' | 'rich' | 'enriched' | 'stub_invalid' | 'preview_only';

    // Optional metadata from truth libraries (used for display; safe to omit in index mode).
    schema_version?: string | number;
    proto_tags?: unknown;
    primary_ref?: PrimaryRef;
    /** Physical carrier identity retained when same-frame layers are folded for display. */
    truthContext?: CapturedMessageTruthContext;
    /** Linked library identity; never replaces the captured occurrence ID. */
    truthReferenceId?: string;
    
    // Configuration Fields
    gNodeB?: string;
    amf?: string;
    ue?: string;

    // Instance / Role support
    roleset?: string[]; // e.g. ["gNB$A", "AMF$A", "AMF$B"]
    from_role?: string; // e.g. "gNB$A"
    to_role?: string;   // e.g. "AMF$B"
    
    mandatoryIEs: IENode[];
    optionalIEs: IENode[];
    
    isEnabled: boolean; // Toggle switch state
    styleVariant?: 'default' | 'success'; // 'default' for orange, 'success' for green
    comment?: string; // Detailed description/comment from 3GPP or other sources
    summary?: string;
    description?: string;
    steps?: string; // Steps description
    doc?: {
        validation_errors?: string[];
        [key: string]: unknown;
    };
    messageFacts?: MessageTruthFacts;

    ieLoadState?: 'unloaded' | 'loading' | 'ready' | 'error';
    ieLoadError?: string;
}

/** Scenario-defined activity. Its position does not assert an observed capture timestamp. */
export interface StepOperation {
    kind: 'action' | 'configuration' | 'wait';
    target?: string;
    /** Explicit endpoint participants for source instructions such as Payload/FTP. */
    participants?: string[];
    /** Exact application-payload path used for a compact, expandable timeline row. */
    payloadFlow?: { direction: 'UL' | 'DL'; packetCount: number; path: string[] };
    description?: string;
    phase?: 'precondition' | 'timeline';
    provenance?: 'scenario' | 'implementation' | 'standard';
    evidence?: {
        basis: 'script_definition' | 'execution_record';
        captureId?: string;
        artifact?: string;
        note?: string;
        /** Seconds from the linked capture start; only meaningful for execution records. */
        relativeTime?: number;
    };
    source?: string;
    effect?: string;
    configuration?: { path: string; value: string; previousValue?: string }[];
    wait?: {
        mode: 'duration' | 'event' | 'timer';
        durationSeconds?: number;
        condition?: string;
        timeoutSeconds?: number;
        timerName?: string;
    };
    relatedStepIds?: string[];
    /** Stable public card identifier; source operation details are fetched separately. */
    publicActionId?: string;
}

export interface GenericStep extends StepBase {
    type: 'generic';
    title: string; // e.g., "Optional IE"
    children: IENode[];
    /** Public projection marker for a source configuration step. */
    public_marker?: boolean;
    operation?: StepOperation;
    /** Editorial explanation, independent of executable/declared operations. */
    annotation?: {
        text: string;
        captureSuggestion?: {
            candidateId: string; producer: string; assetId: string; pcapSha256: string; decodeRevision: string;
            targetMessageId: string; evidenceMessageIds: string[]; proposedText: string;
            targetMessageIds?: string[];
            caseNoteStatus?: 'not_reached' | 'supported_not_applicable' | 'insufficient_coverage' | 'unresolved';
            nodePlacement?: { participantId: string; beforeMessageId: string };
            proposedTitle?: string;
            fields: { messageId: string; frame: number; path: string[] }[];
            focus?: { model: string; promptVersion: string; inputSha256: string; rank: number; receiptId?: string };
            visio?: { caseId: string; revision: string; recordingId: string; sourceSha256: string; noteId: string };
            caseReference?: { caseId: number; revision: number; noteId: string; reference: string };
        };
        source?: string;
        sourceText?: string;
        sourceStep?: string;
        /** Explicit associations to stable step IDs; absence means owner-level documentation. */
        targetStepIds?: string[];
        fieldPath?: string[];
        evidenceStepIds?: string[];
        /** Reading location only; never a condition or an executable timeline item. */
        placement?: { kind: 'steps'; detailsOnly?: true }
            | { kind: 'between'; participantId?: string; afterStepId?: string; beforeStepId?: string }
            | { kind: 'node'; participantId?: string; afterStepId?: string; beforeStepId?: string }
            | { kind: 'reference'; startParticipantId?: string; endParticipantId?: string; afterStepId?: string; beforeStepId?: string };
        /** Explicit destination; the diagram span is not the referenced procedure. */
        reference?: { procedureInstanceId?: string; href?: string };
        /** Order in the owning notes document, independent of timeline numbering. */
        documentOrder?: number;
    };
}

export type TestStep = MessageStep | GenericStep;
