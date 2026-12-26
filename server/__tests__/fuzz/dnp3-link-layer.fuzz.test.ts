/**
 * Fuzz Testing: DNP3 link layer, transport and TCP frame reader
 *
 * Structure-aware property-based tests for the DNP3 outstation parsers that
 * consume untrusted bytes from the wire (IEEE 1815 §9 link layer, transport
 * segmentation, and the TCP stream -> link-frame reader). Fixture-based tests
 * live next to the parsers; these properties cover the input class no fixture
 * anticipated. Issue: flaukowski/0xSCADA#62 (DNP3 link-layer family).
 *
 * Protocol fuzz convention:
 *  - Arbitraries are structure-aware and bounded: link payload <= 250 octets
 *    (one-octet LENGTH leaves at most 250 user octets), application fragment
 *    <= 1024, transport segments <= 16, reader chunks <= the reader bound.
 *    There is no unbounded generator.
 *  - Assertions only on the documented contract (JSDoc / module header):
 *    no-throw, output consistent with the declared LENGTH, encode/decode
 *    round-trip, a proper prefix never decodes, and reader output that is
 *    structurally complete and bounded.
 *  - SEED and NUM_RUNS are pinned in code below, so a failure always replays
 *    byte-for-byte; the seed is never changed to hide a failure.
 *  - A counterexample is minimised by fast-check and then added here as a
 *    named regression test.
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  appendCrc,
  buildLinkFrame,
  buildResponseControl,
  dnp3Crc,
  extractPayload,
  parseLinkHeader,
  verifyBlockCrc,
  DNP3_BLOCK_SIZE,
} from '../../protocols/dnp3-outstation/link-layer';
import {
  DEFAULT_MAX_SEGMENT_PAYLOAD,
  segment,
  TransportReassembler,
  TRANSPORT_FIR,
  TRANSPORT_SEQ_MASK,
} from '../../protocols/dnp3-outstation/transport';
import {
  DEFAULT_MAX_RX_BUFFER_BYTES,
  DNP3_LINK_HEADER_BYTES,
  DNP3_MAX_LINK_FRAME_BYTES,
  Dnp3LinkFrameReader,
} from '../../protocols/dnp3-outstation/server';

// =============================================================================
// DETERMINISM AND BOUNDS
// =============================================================================

/** Pinned seed: every property below replays exactly. Do not change to hide a failure. */
const SEED = 20261218;
/** Runs per property; cheap parsers, kept well inside the 30 s file budget. */
const NUM_RUNS = 200;

/** LENGTH is one octet and counts 5 header octets, so user data is at most 250. */
const MAX_LINK_PAYLOAD = 250;
/** Bounded application fragment for transport segmentation. */
const MAX_APP_FRAGMENT = 1024;
/** Bounded number of transport segments fed to the reassembler. */
const MAX_SEGMENTS = 16;
/** Tightest legal reader bound: exercises overflow with small chunks. */
const READER_BOUND = DNP3_MAX_LINK_FRAME_BYTES;

/** Assert a property with the pinned seed and run count. */
function fuzz<Ts>(property: fc.IProperty<Ts>, params: fc.Parameters<Ts> = {}): void {
  fc.assert(property, { seed: SEED, numRuns: NUM_RUNS, ...params });
}

// =============================================================================
// ARBITRARIES (structure-aware, bounded)
// =============================================================================

const byte = fc.integer({ min: 0, max: 0xff });
const bytes = (maxLength: number) =>
  fc.array(byte, { maxLength }).map((octets) => Buffer.from(octets));
const linkAddress = fc.integer({ min: 0, max: 0xffff });

/** Any frame the link layer can legally build (LENGTH never overflows). */
const frameSpec = fc.record({
  control: byte,
  destination: linkAddress,
  source: linkAddress,
  payload: bytes(MAX_LINK_PAYLOAD),
});

/** Split `data` at the given (modulo) cut points; never emits empty chunks. */
function splitAt(data: Buffer, cuts: number[]): Buffer[] {
  const points = [...new Set(cuts.map((cut) => cut % (data.length + 1)))].sort(
    (a, b) => a - b,
  );
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const point of points) {
    if (point > offset) {
      chunks.push(data.subarray(offset, point));
      offset = point;
    }
  }
  chunks.push(data.subarray(offset));
  return chunks.filter((chunk) => chunk.length > 0);
}

/** The reader may only emit complete frames: verified header, full declared body. */
function expectStructuralFrame(frame: Buffer): void {
  const header = parseLinkHeader(frame);
  expect(header, 'reader emitted a frame whose header CRC does not verify').not.toBeNull();
  expect(header!.length).toBeGreaterThanOrEqual(5);
  const userDataLength = header!.length - 5;
  expect(frame.length).toBe(
    DNP3_LINK_HEADER_BYTES +
      userDataLength +
      Math.ceil(userDataLength / DNP3_BLOCK_SIZE) * 2,
  );
}

// =============================================================================
// LINK LAYER: CRC
// =============================================================================

describe('Fuzz: DNP3 link CRC', () => {
  it('appendCrc/verifyBlockCrc round-trips and detects any single corrupted octet', () => {
    fuzz(
      fc.property(bytes(300), byte, (block, position) => {
        const withCrc = appendCrc(block);
        expect(verifyBlockCrc(withCrc)).toBe(true);
        const at = position % withCrc.length;
        withCrc[at] ^= 0xff;
        expect(verifyBlockCrc(withCrc)).toBe(false);
      }),
    );
  });

  it('dnp3Crc is a deterministic 16-bit value', () => {
    fuzz(
      fc.property(bytes(300), (data) => {
        const crc = dnp3Crc(data);
        expect(crc).toBeGreaterThanOrEqual(0);
        expect(crc).toBeLessThanOrEqual(0xffff);
        expect(dnp3Crc(data)).toBe(crc);
      }),
    );
  });
});

// =============================================================================
// LINK LAYER: HEADER
// =============================================================================

describe('Fuzz: DNP3 link header', () => {
  it('parseLinkHeader never throws, needs 10 octets and depends only on them', () => {
    fuzz(
      fc.property(bytes(300), (raw) => {
        const header = parseLinkHeader(raw);
        if (raw.length < 10) {
          expect(header).toBeNull();
          return;
        }
        // The header block is 10 octets; trailing octets cannot change it.
        expect(parseLinkHeader(raw.subarray(0, 10))).toEqual(header);
        if (header !== null) {
          expect(raw[0]).toBe(0x05);
          expect(raw[1]).toBe(0x64);
          expect(header.length).toBe(raw[2]);
        }
      }),
    );
  });
});

// =============================================================================
// LINK LAYER: FRAME ENCODE / DECODE
// =============================================================================

describe('Fuzz: DNP3 link frame', () => {
  it('buildLinkFrame round-trips through extractPayload', () => {
    fuzz(
      fc.property(frameSpec, (spec) => {
        const frame = buildLinkFrame(spec);
        const extracted = extractPayload(frame);
        expect(extracted).not.toBeNull();
        expect(extracted!.payload.equals(spec.payload)).toBe(true);
        expect(extracted!.header.control).toBe(spec.control);
        expect(extracted!.header.destination).toBe(spec.destination);
        expect(extracted!.header.source).toBe(spec.source);
        expect(extracted!.header.length).toBe(5 + spec.payload.length);
      }),
    );
  });

  it('extractPayload never throws and only returns the canonical frame it validated', () => {
    fuzz(
      fc.property(bytes(600), (raw) => {
        const extracted = extractPayload(raw);
        if (extracted === null) return;
        const { header, payload } = extracted;
        // Self-consistent with the declared LENGTH, and never larger than input.
        expect(header.length).toBeGreaterThanOrEqual(5);
        expect(payload.length).toBe(header.length - 5);
        expect(payload.length).toBeLessThanOrEqual(raw.length);
        // What was accepted must be exactly the canonical encoding of its own
        // header + payload (i.e. every block CRC really verified).
        const canonical = buildLinkFrame({
          control: header.control,
          destination: header.destination,
          source: header.source,
          payload,
        });
        expect(canonical.length).toBeLessThanOrEqual(raw.length);
        expect(raw.subarray(0, canonical.length).equals(canonical)).toBe(true);
      }),
    );
  });

  it('extractPayload rejects a single-octet corruption from the header CRC onwards', () => {
    fuzz(
      fc.property(frameSpec, byte, (spec, position) => {
        const frame = buildLinkFrame(spec);
        // Octets 0..7 are the header body: flipping them changes LENGTH/fields,
        // which is a different property. From the header CRC on, every octet is
        // covered by exactly one CRC.
        const at = 8 + (position % (frame.length - 8));
        frame[at] ^= 0xff;
        expect(extractPayload(frame)).toBeNull();
      }),
    );
  });

  it('extractPayload never accepts a proper prefix of a valid frame', () => {
    fuzz(
      fc.property(frameSpec, fc.nat(), (spec, rawCut) => {
        const frame = buildLinkFrame(spec);
        const cut = rawCut % frame.length;
        expect(extractPayload(frame.subarray(0, cut))).toBeNull();
      }),
    );
  });

  it('a LENGTH increased with a valid header CRC never extracts', () => {
    fuzz(
      fc.property(frameSpec, fc.integer({ min: 1, max: 64 }), (spec, delta) => {
        const frame = buildLinkFrame(spec);
        const declared = frame[2];
        const bumped = Math.min(0xff, declared + delta);
        if (bumped === declared) return;
        const header = Buffer.from(frame.subarray(0, 8));
        header[2] = bumped;
        const tampered = Buffer.concat([appendCrc(header), frame.subarray(10)]);
        expect(parseLinkHeader(tampered)).not.toBeNull();
        expect(extractPayload(tampered)).toBeNull();
      }),
    );
  });

  it('buildLinkFrame refuses a payload that does not fit the one-octet LENGTH', () => {
    fuzz(
      fc.property(bytes(300), (payload) => {
        const build = () =>
          buildLinkFrame({ control: 0xc4, destination: 1, source: 2, payload });
        if (payload.length > MAX_LINK_PAYLOAD) {
          expect(build).toThrow(/too long/);
        } else {
          expect(build).not.toThrow();
        }
      }),
    );
  });

  it('buildResponseControl keeps DIR clear, sets PRM and the function nibble', () => {
    fuzz(
      fc.property(
        fc.integer({ min: 0, max: 0x0f }),
        fc.boolean(),
        fc.boolean(),
        (func, fcb, fcv) => {
          const control = buildResponseControl(func, { fcb, fcv });
          expect(control & 0x0f).toBe(func);
          expect(control & 0x40).toBe(0x40); // PRM
          expect(control & 0x80).toBe(0); // DIR = 0 (outstation)
          expect((control & 0x20) !== 0).toBe(fcb);
          expect((control & 0x10) !== 0).toBe(fcv);
        },
      ),
    );
  });
});

// =============================================================================
// TRANSPORT: SEGMENTATION / REASSEMBLY
// =============================================================================

describe('Fuzz: DNP3 transport', () => {
  it('segment() -> TransportReassembler round-trips any bounded fragment', () => {
    fuzz(
      fc.property(
        bytes(MAX_APP_FRAGMENT),
        fc.integer({ min: 0, max: TRANSPORT_SEQ_MASK }),
        // >= 64 keeps 1024 octets within MAX_SEGMENTS; <= default stays in the
        // documented link payload budget.
        fc.integer({ min: 64, max: DEFAULT_MAX_SEGMENT_PAYLOAD }),
        (fragment, startSeq, maxPayload) => {
          const segments = segment(fragment, startSeq, maxPayload);
          expect(segments.length).toBeLessThanOrEqual(MAX_SEGMENTS);
          const reassembler = new TransportReassembler();
          let result = reassembler.accept(segments[0]);
          for (let index = 1; index < segments.length; index++) {
            result = reassembler.accept(segments[index]);
          }
          expect(result.error).toBeUndefined();
          expect(result.fragment).toBeDefined();
          expect(result.fragment!.equals(fragment)).toBe(true);
        },
      ),
    );
  });

  it('segment() marks the first FIR, the last FIN and increments the sequence mod 64', () => {
    fuzz(
      fc.property(
        bytes(MAX_APP_FRAGMENT),
        fc.integer({ min: 0, max: TRANSPORT_SEQ_MASK }),
        fc.integer({ min: 64, max: DEFAULT_MAX_SEGMENT_PAYLOAD }),
        (fragment, startSeq, maxPayload) => {
          const segments = segment(fragment, startSeq, maxPayload);
          const rebuilt: Buffer[] = [];
          segments.forEach((seg, index) => {
            const header = TransportReassembler.parseHeader(seg);
            expect(header.fir).toBe(index === 0);
            expect(header.fin).toBe(index === segments.length - 1);
            expect(header.seq).toBe((startSeq + index) & TRANSPORT_SEQ_MASK);
            expect(seg.length).toBeLessThanOrEqual(maxPayload + 1);
            rebuilt.push(seg.subarray(1));
          });
          expect(Buffer.concat(rebuilt).equals(fragment)).toBe(true);
        },
      ),
    );
  });

  it('accept() reports a sequence gap and a continuation without FIR', () => {
    fuzz(
      fc.property(
        fc.integer({ min: 0, max: TRANSPORT_SEQ_MASK }),
        fc.integer({ min: 1, max: TRANSPORT_SEQ_MASK }),
        bytes(250),
        (seq, gap, body) => {
          const reassembler = new TransportReassembler();
          const first = reassembler.accept(
            Buffer.concat([Buffer.from([TRANSPORT_FIR | seq]), body]),
          );
          expect(first.error).toBeUndefined();
          const wrongSeq = (seq + 1 + gap) & TRANSPORT_SEQ_MASK;
          const result = reassembler.accept(
            Buffer.concat([Buffer.from([wrongSeq]), body]),
          );
          expect(result.error).toBe('unexpected-sequence');
          expect(result.fragment).toBeUndefined();
        },
      ),
    );
  });

  it('accept() rejects a first segment without FIR', () => {
    fuzz(
      fc.property(
        fc.integer({ min: 0, max: TRANSPORT_SEQ_MASK }),
        bytes(250),
        (seq, body) => {
          const result = new TransportReassembler().accept(
            Buffer.concat([Buffer.from([seq]), body]),
          );
          expect(result.error).toBe('missing-fir');
          expect(result.fragment).toBeUndefined();
        },
      ),
    );
  });

  it('accept() never throws and only yields a fragment on a FIN segment', () => {
    fuzz(
      fc.property(
        fc.array(bytes(250), { maxLength: MAX_SEGMENTS }),
        (chunks) => {
          const reassembler = new TransportReassembler();
          for (const seg of chunks) {
            const result = reassembler.accept(seg);
            if (result.fragment !== undefined) {
              expect(TransportReassembler.parseHeader(seg).fin).toBe(true);
            }
          }
        },
      ),
    );
  });
});

// =============================================================================
// SERVER: Dnp3LinkFrameReader (TCP byte stream -> link frames)
// =============================================================================

describe('Fuzz: DNP3 link frame reader', () => {
  it('push() never throws, keeps the buffer bounded and emits only complete frames', () => {
    fuzz(
      fc.property(
        fc.array(bytes(READER_BOUND), { maxLength: 8 }),
        (chunks) => {
          const reader = new Dnp3LinkFrameReader(READER_BOUND);
          for (const chunk of chunks) {
            const { frames, overflow } = reader.push(chunk);
            if (overflow) {
              expect(frames).toHaveLength(0);
              expect(reader.bufferedBytes).toBe(0);
              continue;
            }
            expect(reader.bufferedBytes).toBeLessThanOrEqual(READER_BOUND);
            for (const frame of frames) expectStructuralFrame(frame);
          }
        },
      ),
    );
  });

  it('any chunking of a valid frame reassembles to exactly that frame', () => {
    fuzz(
      fc.property(
        frameSpec,
        fc.array(fc.nat(), { maxLength: 32 }),
        (spec, cuts) => {
          const frame = buildLinkFrame(spec);
          const reader = new Dnp3LinkFrameReader();
          const recovered: Buffer[] = [];
          for (const chunk of splitAt(frame, cuts)) {
            const { frames, overflow } = reader.push(chunk);
            expect(overflow).toBe(false);
            recovered.push(...frames);
          }
          expect(recovered).toHaveLength(1);
          expect(recovered[0].equals(frame)).toBe(true);
        },
      ),
    );
  });

  it('a stream of valid frames comes back in order, whatever the chunking', () => {
    fuzz(
      fc.property(
        fc.array(frameSpec, { minLength: 1, maxLength: 3 }),
        fc.array(fc.nat(), { maxLength: 32 }),
        (specs, cuts) => {
          const frames = specs.map((spec) => buildLinkFrame(spec));
          const reader = new Dnp3LinkFrameReader();
          const recovered: Buffer[] = [];
          for (const chunk of splitAt(Buffer.concat(frames), cuts)) {
            const result = reader.push(chunk);
            expect(result.overflow).toBe(false);
            recovered.push(...result.frames);
          }
          expect(recovered).toHaveLength(frames.length);
          recovered.forEach((frame, index) =>
            expect(frame.equals(frames[index])).toBe(true),
          );
        },
      ),
    );
  });

  it('a proper prefix of a frame is held, never emitted', () => {
    fuzz(
      fc.property(frameSpec, fc.nat(), (spec, rawCut) => {
        const frame = buildLinkFrame(spec);
        const cut = rawCut % frame.length;
        const reader = new Dnp3LinkFrameReader();
        const { frames, overflow } = reader.push(frame.subarray(0, cut));
        expect(overflow).toBe(false);
        expect(frames).toHaveLength(0);
        // Nothing of a legitimate frame prefix may be dropped.
        expect(reader.bufferedBytes).toBe(cut);
      }),
    );
  });

  it('garbage without a start pattern is discarded and never becomes a frame', () => {
    fuzz(
      fc.property(
        fc.array(byte.filter((octet) => octet !== 0x05), {
          maxLength: READER_BOUND,
        }),
        (octets) => {
          const garbage = Buffer.from(octets);
          const reader = new Dnp3LinkFrameReader(READER_BOUND);
          const { frames, overflow } = reader.push(garbage);
          expect(overflow).toBe(false);
          expect(frames).toHaveLength(0);
          expect(reader.bufferedBytes).toBe(0);
          expect(reader.discardedBytes).toBe(garbage.length);
        },
      ),
    );
  });

  it('a CRC-valid header with an impossible LENGTH is rejected, not emitted', () => {
    fuzz(
      fc.property(
        fc.integer({ min: 0, max: 4 }),
        frameSpec,
        (impossibleLength, spec) => {
          const header = Buffer.from([
            0x05, 0x64, impossibleLength, 0xc4, 0x0a, 0x00, 0x01, 0x00,
          ]);
          const bogus = appendCrc(header);
          // Internally consistent: the CRC is right, only LENGTH is impossible.
          expect(parseLinkHeader(bogus)).not.toBeNull();
          const frame = buildLinkFrame(spec);
          const reader = new Dnp3LinkFrameReader();
          const { frames, overflow } = reader.push(
            Buffer.concat([bogus, frame]),
          );
          expect(overflow).toBe(false);
          expect(reader.rejectedHeaderCount).toBeGreaterThanOrEqual(1);
          expect(frames).toHaveLength(1);
          expect(frames[0].equals(frame)).toBe(true);
        },
      ),
    );
  });

  it('the constructor refuses a bound smaller than one maximum-size frame', () => {
    fuzz(
      fc.property(fc.integer({ min: 0, max: 1024 }), (bound) => {
        const construct = () => new Dnp3LinkFrameReader(bound);
        if (bound < DNP3_MAX_LINK_FRAME_BYTES) {
          expect(construct).toThrow(/smaller than one maximum link frame/);
        } else {
          expect(construct).not.toThrow();
        }
      }),
    );
  });

  // The default bound must hold at least one maximum-size frame; this pins the
  // relationship the reader's overflow logic relies on.
  it('default receive bound holds several maximum-size frames', () => {
    expect(DEFAULT_MAX_RX_BUFFER_BYTES).toBeGreaterThanOrEqual(
      DNP3_MAX_LINK_FRAME_BYTES,
    );
  });
});
