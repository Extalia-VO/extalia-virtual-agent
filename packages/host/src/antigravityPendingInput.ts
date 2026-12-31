/** Read just the public Step → CortexStepUserInput → TextOrScopeItem fields.
 * AgentMessage.stepPayload is protobuf bytes, even in a Connect JSON response.
 * Never interpret free-form content, tool output or a system message as user input.
 */
const utf8 = new TextDecoder('utf-8', { fatal: true });
type Field = { number: number; bytes?: Uint8Array; integer?: number };
function* fields(data: Uint8Array): Generator<Field> {
  let at = 0, count = 0;
  const uint32 = () => {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = data[at++];
      if (byte === undefined || shift === 28 && byte > 15) throw new Error('Invalid protobuf integer');
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid protobuf integer');
  };
  while (at < data.length) {
    const key = uint32(), number = key >>> 3, wire = key & 7;
    if (!number || ++count > 4096) throw new Error('Invalid protobuf field');
    if (wire === 0) { yield { number, integer: uint32() }; continue; }
    const size = wire === 2 ? uint32() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (size < 0 || at + size > data.length) throw new Error('Invalid protobuf length');
    yield { number, bytes: wire === 2 ? data.subarray(at, at + size) : undefined };
    at += size;
  }
}

function text(field: Field) {
  if (!field.bytes) throw new Error('Invalid protobuf text');
  return utf8.decode(field.bytes);
}

function userInput(bytes: Uint8Array, extras: number) {
  let clientMessageId: string | undefined, userResponse: string | undefined;
  let unrecognized = false;
  const items: { text: string }[] = [];
  for (const field of fields(bytes)) {
    if (field.number === 19) {
      if (clientMessageId !== undefined) throw new Error('Duplicate client ID');
      clientMessageId = text(field);
    } else if (field.number === 2) {
      if (userResponse !== undefined) throw new Error('Duplicate user response');
      userResponse = text(field);
    } else if (field.number === 3) {
      if (!field.bytes) throw new Error('Invalid input item');
      const parts = [...fields(field.bytes)];
      if (parts.length !== 1) throw new Error('Ambiguous input item');
      if (parts[0]!.number === 1) items.push({ text: text(parts[0]!) });
      else extras++;
    } else if ([5, 7, 9, 10, 11, 15].includes(field.number)) extras++;
    else unrecognized = true;
  }
  if (extras > 1024) throw new Error('Too many input parts');
  return { clientMessageId, userResponse, items, media: Array.from({ length: extras }, () => ({})), unrecognized };
}

function pendingInput(encoded: unknown) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > 2_000_000
    || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid step payload');
  const data = Buffer.from(encoded, 'base64');
  if (data.toString('base64') !== encoded) throw new Error('Invalid step encoding');
  let type: number | undefined, input: Uint8Array | undefined, extras = 0;
  for (const field of fields(data)) {
    if (field.number === 1) {
      if (type !== undefined || field.integer === undefined) throw new Error('Invalid step type');
      type = field.integer;
    } else if (field.number === 19) {
      if (input || !field.bytes) throw new Error('Invalid user input');
      input = field.bytes;
    } else if (field.number === 155) extras++;
  }
  if (type === undefined || type === 0) throw new Error('Unknown step type');
  if (!input && type !== 14) return;
  if (type !== 14 || !input) throw new Error('Ambiguous user input');
  return userInput(input, extras);
}

/** Pending input for the next invocation is separate from the when-idle queue. */
export function antigravityPendingInputs(messages: Record<string, unknown>[]) {
  try {
    const inputs = [];
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.hideFromUser === true || message.deliveryStrategy === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION') continue;
      if (message.hideFromUser !== undefined && message.hideFromUser !== false) return;
      if (message.deliveryStrategy !== undefined && message.deliveryStrategy !== 'MESSAGE_DELIVERY_STRATEGY_UNSPECIFIED'
        && message.deliveryStrategy !== 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE') return;
      if (message.stepPayload === undefined) {
        if (typeof message.content !== 'string') return;
        continue;
      }
      const input = pendingInput(message.stepPayload);
      if (!input) continue;
      const id = input.clientMessageId || message.id;
      if (typeof id !== 'string' || !id || id.length > 256 || id.includes('\0') || ids.has(id)) return;
      ids.add(id);
      const { clientMessageId, userResponse, items, media } = input;
      inputs.push({ clientMessageId, userResponse, items, media, id, envelopeId: message.id });
    }
    return inputs;
  } catch { return undefined; }
}

export function validAntigravityQueueId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
    && [...value].every(character => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    });
}

type RemovalTarget = { itemId: string; messageId: string; recipient: string; index: number; text: string };

/** Resolve deletion identity from the envelope and count aliases across the entire stream. */
export function antigravityRemovalTargets(messages: Record<string, unknown>[], recipient: string): RemovalTarget[] {
  const targets: RemovalTarget[] = [];
  const identities = new Map<string, number>();
  try {
    for (const [index, message] of messages.entries()) {
      const input = message.stepPayload === undefined ? undefined : pendingInput(message.stepPayload);
      const messageId = message.id;
      const itemId = input?.clientMessageId ?? messageId;
      for (const id of new Set([messageId, input?.clientMessageId])) {
        if (validAntigravityQueueId(id)) identities.set(id, (identities.get(id) ?? 0) + 1);
      }
      if (!input || input.unrecognized || input.media.length || message.recipient !== recipient
        || (message.hideFromUser !== undefined && message.hideFromUser !== false)
        || message.deliveryStrategy !== 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE'
        || (message.truncated !== undefined && message.truncated !== false)
        || (message.content !== undefined && message.content !== '')
        || !validAntigravityQueueId(messageId) || !validAntigravityQueueId(itemId)) continue;
      const itemText = input.items.map(part => part.text).join('\n').trim();
      const responseText = input.userResponse?.trim();
      if (itemText && responseText && itemText !== responseText) continue;
      const text = itemText || responseText;
      if (text) targets.push({ itemId, messageId, recipient, index, text });
    }
  } catch {
    return [];
  }
  return targets.filter(target => identities.get(target.messageId) === 1 && identities.get(target.itemId) === 1);
}
