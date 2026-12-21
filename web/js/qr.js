/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, Versions 1..20, ECC L/M).
 * Generates QR codes 100% locally in the browser so pairing tokens never touch any third-party server.
 */

const ECC_LEVELS = {
  L: {
    formatBits: 1,
    eccPerBlock: [
      0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18,
      20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
    ],
    numBlocks: [
      0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4,
      4, 4, 4, 4, 6, 6, 6, 6, 7, 8,
    ],
  },
  M: {
    formatBits: 0,
    eccPerBlock: [
      0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26,
      30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
    ],
    numBlocks: [
      0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5,
      5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
    ],
  },
};

function getNumRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function getNumDataCodewords(ver, ecl) {
  return (
    Math.floor(getNumRawDataModules(ver) / 8) -
    ecl.eccPerBlock[ver] * ecl.numBlocks[ver]
  );
}

function getAlignmentPatternPositions(ver) {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const size = ver * 4 + 17;
  const step = Math.ceil((size - 13) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsComputeDivisor(degree) {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsComputeRemainder(data, divisor) {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let j = 0; j < divisor.length; j += 1) {
      result[j] ^= gfMul(divisor[j], factor);
    }
  }
  return result;
}

function appendBits(val, len, bitBuf) {
  for (let i = len - 1; i >= 0; i -= 1) {
    bitBuf.push((val >>> i) & 1);
  }
}

function encodeDataCodewords(bytes, ver, ecl) {
  const dataCapacityBytes = getNumDataCodewords(ver, ecl);
  const dataCapacityBits = dataCapacityBytes * 8;
  const ccBits = ver <= 9 ? 8 : 16;

  const bits = [];
  // Byte mode indicator (0100)
  appendBits(0b0100, 4, bits);
  appendBits(bytes.length, ccBits, bits);
  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bytes[i], 8, bits);
  }

  // Terminator (up to 4 zero bits)
  appendBits(0, Math.min(4, dataCapacityBits - bits.length), bits);
  // Pad to byte boundary
  appendBits(0, (8 - (bits.length % 8)) % 8, bits);
  // Pad bytes alternating 0xEC, 0x11
  for (let padByte = 0xec; bits.length < dataCapacityBits; padByte ^= 0xec ^ 0x11) {
    appendBits(padByte, 8, bits);
  }

  const codewords = new Uint8Array(dataCapacityBytes);
  for (let i = 0; i < bits.length; i += 1) {
    codewords[i >>> 3] |= bits[i] << (7 - (i & 7));
  }
  return codewords;
}

function addEccAndInterleave(data, ver, ecl) {
  const numBlocks = ecl.numBlocks[ver];
  const blockEccLen = ecl.eccPerBlock[ver];
  const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);

  const blocks = [];
  const rsDiv = rsComputeDivisor(blockEccLen);
  let k = 0;
  for (let i = 0; i < numBlocks; i += 1) {
    const datLen = shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1);
    const dat = data.subarray(k, k + datLen);
    k += datLen;
    const ecc = rsComputeRemainder(dat, rsDiv);
    blocks.push({ data: dat, ecc });
  }

  const result = new Uint8Array(rawCodewords);
  let outIdx = 0;
  const maxDataLen = shortBlockLen - blockEccLen + 1;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let j = 0; j < blocks.length; j += 1) {
      if (i < blocks[j].data.length) {
        result[outIdx++] = blocks[j].data[i];
      }
    }
  }
  for (let i = 0; i < blockEccLen; i += 1) {
    for (let j = 0; j < blocks.length; j += 1) {
      result[outIdx++] = blocks[j].ecc[i];
    }
  }
  return result;
}

function buildMatrix(ver, ecl, allCodewords) {
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunctionModule = (x, y, isDark) => {
    modules[y][x] = isDark ? 1 : 0;
    isFunction[y][x] = 1;
  };

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunctionModule(6, i, i % 2 === 0);
    setFunctionModule(i, 6, i % 2 === 0);
  }

  // Finder patterns + separators
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = cx + dx;
        const yy = cy + dy;
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) {
          setFunctionModule(xx, yy, dist !== 2 && dist !== 4);
        }
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  const alignPos = getAlignmentPatternPositions(ver);
  for (let i = 0; i < alignPos.length; i += 1) {
    for (let j = 0; j < alignPos.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === alignPos.length - 1) ||
        (i === alignPos.length - 1 && j === 0)
      ) {
        continue;
      }
      const cx = alignPos[i];
      const cy = alignPos[j];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFunctionModule(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve format info bits (will be filled after mask selection)
  const drawFormatBits = (mask) => {
    const data = (ecl.formatBits << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    const bits = ((data << 10) | rem) ^ 0x5412;

    for (let i = 0; i <= 5; i += 1) setFunctionModule(8, i, ((bits >>> i) & 1) !== 0);
    setFunctionModule(8, 7, ((bits >>> 6) & 1) !== 0);
    setFunctionModule(8, 8, ((bits >>> 7) & 1) !== 0);
    setFunctionModule(7, 8, ((bits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i += 1) setFunctionModule(14 - i, 8, ((bits >>> i) & 1) !== 0);

    for (let i = 0; i < 8; i += 1) setFunctionModule(size - 1 - i, 8, ((bits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i += 1) setFunctionModule(8, size - 15 + i, ((bits >>> i) & 1) !== 0);
    setFunctionModule(8, size - 8, true); // Dark module
  };
  drawFormatBits(0);

  // Version info bits (for version >= 7)
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(a, b, bit);
      setFunctionModule(b, a, bit);
    }
  }

  // Draw data codewords in 2-column zigzag from bottom-right
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIdx < allCodewords.length * 8) {
          modules[y][x] = (allCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
      }
    }
  }

  // Mask application helper
  const applyMask = (mask) => {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (isFunction[y][x]) continue;
        let invert = false;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          default: break;
        }
        if (invert) modules[y][x] ^= 1;
      }
    }
  };

  // Standard 4-rule penalty score
  const getPenaltyScore = () => {
    let result = 0;
    // Rule 1: adjacent modules in row/col with same color
    for (let y = 0; y < size; y += 1) {
      let runColor = modules[y][0];
      let runLen = 1;
      for (let x = 1; x < size; x += 1) {
        if (modules[y][x] === runColor) {
          runLen += 1;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result += 1;
        } else {
          runColor = modules[y][x];
          runLen = 1;
        }
      }
    }
    for (let x = 0; x < size; x += 1) {
      let runColor = modules[0][x];
      let runLen = 1;
      for (let y = 1; y < size; y += 1) {
        if (modules[y][x] === runColor) {
          runLen += 1;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result += 1;
        } else {
          runColor = modules[y][x];
          runLen = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks of same color
    for (let y = 0; y < size - 1; y += 1) {
      for (let x = 0; x < size - 1; x += 1) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
          result += 3;
        }
      }
    }
    // Rule 3: finder-like 1:1:3:1:1 patterns (with 4 white on either side)
    const countFinderLike = (arr) => {
      let hits = 0;
      for (let i = 0; i <= arr.length - 11; i += 1) {
        if (
          arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 0 && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0
        ) {
          hits += 1;
        } else if (
          arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 && arr[i + 7] === 1 &&
          arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1
        ) {
          hits += 1;
        }
      }
      return hits;
    };
    const colBuf = new Uint8Array(size);
    for (let y = 0; y < size; y += 1) result += countFinderLike(modules[y]) * 40;
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) colBuf[y] = modules[y][x];
      result += countFinderLike(colBuf) * 40;
    }
    // Rule 4: dark module balance
    let dark = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) dark += modules[y][x];
    }
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += Math.max(0, k) * 10;
    return result;
  };

  // Evaluate all 8 masks and keep lowest penalty
  let bestMask = 0;
  let minPenalty = Infinity;
  for (let m = 0; m < 8; m += 1) {
    applyMask(m);
    drawFormatBits(m);
    const penalty = getPenaltyScore();
    if (penalty < minPenalty) {
      minPenalty = penalty;
      bestMask = m;
    }
    applyMask(m); // XOR back to unmasked
  }
  applyMask(bestMask);
  drawFormatBits(bestMask);

  return { version: ver, size, modules, mask: bestMask };
}

/**
 * Encode a UTF-8 string into a QR matrix (Byte mode).
 */
export function encodeQrMatrix(text, level = 'L') {
  const ecl = ECC_LEVELS[level] || ECC_LEVELS.L;
  const bytes = new TextEncoder().encode(String(text || ''));

  let chosenVer = 0;
  for (let ver = 1; ver <= 20; ver += 1) {
    const ccBits = ver <= 9 ? 8 : 16;
    const neededBits = 4 + ccBits + bytes.length * 8;
    const capBits = getNumDataCodewords(ver, ecl) * 8;
    if (neededBits <= capBits) {
      chosenVer = ver;
      break;
    }
  }
  if (!chosenVer) {
    throw new Error('二维码内容过长，超出版本 20 容量限制');
  }

  const dataCw = encodeDataCodewords(bytes, chosenVer, ecl);
  const fullCw = addEccAndInterleave(dataCw, chosenVer, ecl);
  return buildMatrix(chosenVer, ecl, fullCw);
}

/**
 * Render a crisp, compact SVG string for the encoded QR code (always dark modules on white quiet-zone).
 */
export function renderQrSvg(text, { level = 'L', quietZone = 4, sizePx = 220 } = {}) {
  const qr = encodeQrMatrix(text, level);
  const dim = qr.size + quietZone * 2;
  const pathParts = [];
  for (let y = 0; y < qr.size; y += 1) {
    let runStart = -1;
    for (let x = 0; x <= qr.size; x += 1) {
      const dark = x < qr.size && qr.modules[y][x] === 1;
      if (dark && runStart === -1) {
        runStart = x;
      } else if (!dark && runStart !== -1) {
        const len = x - runStart;
        pathParts.push(`M${runStart + quietZone},${y + quietZone}h${len}v1h-${len}z`);
        runStart = -1;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${sizePx}" height="${sizePx}" role="img" aria-label="云同步配对二维码" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#ffffff" rx="2"/><path d="${pathParts.join('')}" fill="#111827"/></svg>`;
}
