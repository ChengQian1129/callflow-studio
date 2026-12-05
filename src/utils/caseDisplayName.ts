const KNOWN_CASE_NAMES: Record<number, string> = {
  // The retained runs use local files; the source has no speed assertion.
  // Do not turn the legacy "500M" title into a measured throughput claim.
  222: 'IPv4 FTP download over a PDU session',
  223: 'IPv4 FTP downloads over two UE sessions',
  225: 'IPv4 FTP upload over a PDU session',
  249: 'Initial registration with two UEs on different gNodeBs',
  250: 'Initial registration with two UEs on the same gNodeB',
  377: 'IPv4 PDU session establishment with FTP upload',
  // The immutable title says ICMP; explicit source steps 18/19 and the same-run
  // payload audit select one-way downlink UDP. Do not advertise ICMP or echo.
  516: 'Single-session IPv4 downlink UDP payload delivery checks',
  802: 'PDU session establishment with multiple PDU sessions and value checks',
};

const ACRONYMS: Record<string, string> = {
  ue: 'UE',
  ues: 'UEs',
  amf: 'AMF',
  udm: 'UDM',
  udr: 'UDR',
  pcf: 'PCF',
  smf: 'SMF',
  upf: 'UPF',
  ausf: 'AUSF',
  nrf: 'NRF',
  nssf: 'NSSF',
  mme: 'MME',
  sgw: 'SGW',
  pgw: 'PGW',
  gnb: 'gNB',
  enodeb: 'eNodeB',
  'e node b': 'eNodeB',
  ng: 'NG',
  ngap: 'NGAP',
  n2: 'N2',
  n3: 'N3',
  n6: 'N6',
  n7: 'N7',
  n26: 'N26',
  nas: 'NAS',
  suci: 'SUCI',
  guti: 'GUTI',
  pdu: 'PDU',
  pfcp: 'PFCP',
  qos: 'QoS',
  dnn: 'DNN',
  nssai: 'NSSAI',
  tac: 'TAC',
  imsi: 'IMSI',
  imeisv: 'IMEISV',
  ipv4: 'IPv4',
  ipv6: 'IPv6',
  ftp: 'FTP',
  http: 'HTTP',
  sbi: 'SBI',
  oam: 'OAM',
  epc: 'EPC',
  cepc: 'cEPC',
  ece: 'ECE',
  ecies: 'ECIES',
  eceis: 'ECEIS',
  ie: 'IE',
  ies: 'IEs',
  ri: 'RI',
  nia1: 'NIA1',
  nia2: 'NIA2',
  nia3: 'NIA3',
  nea0: 'NEA0',
  nea1: 'NEA1',
  nea2: 'NEA2',
  nea3: 'NEA3',
  eia2: 'EIA2',
  eia3: 'EIA3',
  eea1: 'EEA1',
  eea2: 'EEA2',
  eea3: 'EEA3',
  sxa: 'SxA',
  sxb: 'SxB',
  rfsp: 'RFSP',
  drx: 'DRX',
  rrc: 'RRC',
  cm: 'CM',
  an: 'AN',
  up: 'UP',
};

function stripCatalogPrefix(sourceName: string): string {
  return sourceName.trim()
    .replace(/^Generic-5G-Core-(?:MM|SM|CM|OAM)(?:[-_]|$)/i, '')
    .replace(/^Generic-5G-CCXX-?/i, '')
    .replace(/^Generic-5G-Core-?/i, '')
    .replace(/^Generic-5G-?/i, '');
}

function expandShortForms(value: string): string {
  return value
    .replace(/\bsubsRegTimer\b/gi, 'subscription_registration_timer')
    .replace(/\bMul\b/gi, 'multiple')
    .replace(/\bSes\b/gi, 'session')
    .replace(/\bEst\b/gi, 'establishment')
    .replace(/\bReq\b/gi, 'requested')
    .replace(/\bRel\b/gi, 'release')
    .replace(/\bMod\b/gi, 'modification')
    .replace(/\bDif\b/gi, 'different')
    .replace(/\bTri\b/gi, 'triggered')
    .replace(/\bSer\b/gi, 'service')
    .replace(/\bCfg\b/gi, 'configuration')
    .replace(/\bUpd\b/gi, 'update')
    .replace(/\bMsg\b/gi, 'message')
    .replace(/\bVal\b/gi, 'value')
    .replace(/\bChk\b/gi, 'check')
    .replace(/\bReg\b/gi, 'registration')
    .replace(/\bEx\b/gi, 'existing')
    .replace(/\bWithType\b/gi, 'with type')
    .replace(/\bintraAMF\b/gi, 'intra AMF')
    .replace(/\bUEstate\b/gi, 'UE state')
    .replace(/\bUECM\b/gi, 'UE CM')
    .replace(/\bCM[ _-]+IDEL\b/gi, 'CM idle')
    .replace(/\bECMCONNECTED\b/gi, 'ECM connected')
    .replace(/\bECM_CONNECTED\b/gi, 'ECM connected')
    .replace(/\bRAN_gNodeB\b/gi, 'RAN gNodeB')
    .replace(/\bNG_Setup\b/gi, 'NG setup')
    .replace(/\bPDN_connectivity\b/gi, 'PDN connectivity')
    .replace(/\bPDU_Ses\b/gi, 'PDU session')
    .replace(/\bPDU_Session\b/gi, 'PDU session')
    .replace(/\bNSSAI_1\b/gi, 'NSSAI 1');
}

function normalizeFailureCategory(value: string): string {
  // Legacy category tags repeat an outcome already stated by the objective.
  // Leave an unfamiliar/underspecified category intact instead of guessing it.
  if (!/\b(?:unsuccessful|failure|reject(?:ed|ion)?)\b/i.test(value)) return value;
  return value.replace(/^(NAS|NGAP)\s*UNSUC\b(?:\s+\1\b)?/i, '$1');
}

function readableWords(sourceName: string): string {
  const prepared = normalizeFailureCategory(expandShortForms(expandShortForms(stripCatalogPrefix(sourceName))
    .replace(/[_-]/g, ' '))
    .replace(/\bgNodeB\b/gi, 'gNodeB')
    .replace(/\beNodeB\b/gi, 'eNodeB')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/[()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bg Node B\b/gi, 'gNodeB')
    .replace(/\be Node B\b/gi, 'eNodeB')
    .replace(/\boption (IEs?)\b/gi, 'optional $1')
    .replace(/\bsubscription registration timer subscriber NSSAI check\b/gi,
      'with subscription timer and subscriber NSSAI checks')
    .trim());
  if (!prepared) return 'Signaling case';
  const words = prepared.split(' ').map(word => {
    const normalized = word.toLowerCase();
    return ACRONYMS[normalized] || word;
  });
  const result = words.map((word, index) => {
    const normalized = word.toLowerCase();
    const technical = Boolean(ACRONYMS[normalized]) || /^(?:gNodeB|eNodeB|cEPC|IPv\d+|[A-Z]{2,}\d*|\d+[A-Z]+|[A-Z])$/.test(word);
    if (technical) return word;
    const lower = word.toLowerCase();
    return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  }).join(' ');
  return result.charAt(0).toUpperCase() + result.slice(1);
}

/** A user-facing case title derived from the source title without exposing its catalog prefix. */
export function caseDisplayName(sourceName: string, caseNumber?: number): string {
  if (caseNumber !== undefined && KNOWN_CASE_NAMES[caseNumber]) return KNOWN_CASE_NAMES[caseNumber];
  return readableWords(sourceName);
}

/** Search keeps the source title available as an exact lookup key while also matching the visible title. */
export function caseSearchText(sourceName: string, caseNumber?: number): string {
  return `${sourceName} ${caseDisplayName(sourceName, caseNumber)} ${caseNumber === undefined ? '' : `#${caseNumber}`}`.toLowerCase();
}
