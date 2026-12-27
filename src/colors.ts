const HEX_REGEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB_FUNC_REGEX = /^rgba?\(\s*([^)]+?)\s*\)$/i;
const HSL_FUNC_REGEX = /^hsla?\(\s*([^)]+?)\s*\)$/i;
const BYTE_REGEX = /^\d{1,3}$/;
const PERCENT_REGEX = /^\d+(?:\.\d+)?%$/;
const ALPHA_NUM_REGEX = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const HUE_REGEX = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|rad|grad|turn)?$/i;

function isValidByte(s: string): boolean {
  return BYTE_REGEX.test(s) && Number(s) <= 255;
}

function isValidPercent(s: string): boolean {
  return PERCENT_REGEX.test(s) && parseFloat(s) <= 100;
}

function isValidAlpha(s: string): boolean {
  return isValidPercent(s) || (ALPHA_NUM_REGEX.test(s) && Number(s) <= 1);
}

function isValidRgb(text: string): boolean {
  const match = text.match(RGB_FUNC_REGEX);
  if (!match) return false;
  const body = match[1];

  if (body.includes(',')) {
    const parts = body.split(/\s*,\s*/);
    if (parts.length !== 3 && parts.length !== 4) return false;
    const channels = parts.slice(0, 3);
    const validChannels = channels.every(isValidByte) || channels.every(isValidPercent);
    if (!validChannels) return false;
    return parts.length === 3 || isValidAlpha(parts[3]);
  }

  const slashParts = body.split(/\s*\/\s*/);
  if (slashParts.length !== 1 && slashParts.length !== 2) return false;
  const channels = slashParts[0].split(/\s+/);
  if (channels.length !== 3) return false;
  const validChannels = channels.every(isValidByte) || channels.every(isValidPercent);
  if (!validChannels) return false;
  return slashParts.length === 1 || isValidAlpha(slashParts[1]);
}

function isValidHsl(text: string): boolean {
  const match = text.match(HSL_FUNC_REGEX);
  if (!match) return false;
  const body = match[1];

  if (body.includes(',')) {
    const parts = body.split(/\s*,\s*/);
    if (parts.length !== 3 && parts.length !== 4) return false;
    if (!HUE_REGEX.test(parts[0]) || !isValidPercent(parts[1]) || !isValidPercent(parts[2])) return false;
    return parts.length === 3 || isValidAlpha(parts[3]);
  }

  const slashParts = body.split(/\s*\/\s*/);
  if (slashParts.length !== 1 && slashParts.length !== 2) return false;
  const channels = slashParts[0].split(/\s+/);
  if (channels.length !== 3) return false;
  if (!HUE_REGEX.test(channels[0]) || !isValidPercent(channels[1]) || !isValidPercent(channels[2])) return false;
  return slashParts.length === 1 || isValidAlpha(slashParts[1]);
}

export function isColorCode(text: string): boolean {
  return HEX_REGEX.test(text) || isValidRgb(text) || isValidHsl(text);
}

export function renderColorCode(text: string): string | false {
  if (text.startsWith('\\')) {
    const unescaped = text.slice(1);
    if (isColorCode(unescaped)) {
      return `<code>${unescaped}</code>`;
    }
  }

  if (isColorCode(text)) {
    return `<code>${text}<span class="gfm-color_chip"><span style="background-color: ${text};"></span></span></code>`;
  }

  return false;
}
