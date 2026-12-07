-- UERANSIM v3.3 RLS framing from src/lib/rls/rls_pdu.cpp and lib/rrc/rrc.hpp.
-- RRC payloads are decoded by Wireshark's NR RRC dissectors, not invented from logs.
local rls = Proto('ueransim_rls', 'UERANSIM simulated radio link')
local kind = ProtoField.uint8('ueransim_rls.type', 'RLS message type', base.DEC)
local pdu_type = ProtoField.uint8('ueransim_rls.pdu_type', 'PDU type', base.DEC)
local channel = ProtoField.uint32('ueransim_rls.channel', 'RRC channel', base.DEC)
local length = ProtoField.uint32('ueransim_rls.length', 'RRC payload length', base.DEC)
rls.fields = {kind, pdu_type, channel, length}
local channels = {
  [0] = 'nr-rrc.bcch.bch', [1] = 'nr-rrc.bcch.dl.sch',
  [2] = 'nr-rrc.dl.ccch', [3] = 'nr-rrc.dl.dcch', [4] = 'nr-rrc.pcch',
  [5] = 'nr-rrc.ul.ccch', [6] = 'nr-rrc.ul.ccch1', [7] = 'nr-rrc.ul.dcch'
}
function rls.dissector(buffer, pinfo, tree)
  if buffer:len() < 13 or buffer(0,3):uint() ~= 0x030303 then return 0 end
  local root = tree:add(rls, buffer())
  root:add(kind, buffer(4,1))
  if buffer(4,1):uint() ~= 6 or buffer:len() < 26 then return buffer:len() end
  root:add(pdu_type, buffer(13,1))
  root:add(channel, buffer(18,4))
  root:add(length, buffer(22,4))
  local size = buffer(22,4):uint()
  if buffer(13,1):uint() ~= 1 or size == 0 or size > 16384 or 26 + size ~= buffer:len() then return buffer:len() end
  local name = channels[buffer(18,4):uint()]
  if name then
    local decoder = Dissector.get(name)
    if decoder then decoder:call(buffer(26,size):tvb(), pinfo, tree) end
  end
  return buffer:len()
end
DissectorTable.get('udp.port'):add(4997, rls)
rls:register_heuristic('udp', function(buffer, pinfo, tree)
  -- A remapped listener can still carry a complete RlsPduTransmission.
  if buffer:len() < 27 or buffer(0,3):uint() ~= 0x030303
      or buffer(4,1):uint() ~= 6 or buffer(13,1):uint() ~= 1
      or not channels[buffer(18,4):uint()] then return false end
  local size = buffer(22,4):uint()
  if size < 1 or size > 16384 or 26 + size ~= buffer:len() then return false end
  rls.dissector(buffer, pinfo, tree)
  return true
end)
