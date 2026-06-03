/**
 * 最小化 fMP4 封装器
 *
 * 将 H.264 Annex B 视频帧封装为 fMP4 格式供 MSE 播放。
 * 使用精确字节偏移量一次性构建 init segment，避免动态嵌套的错误。
 */
class MP4Remuxer {
    constructor() {
        this.sequenceNumber = 0;
    }

    /**
     * 创建 fMP4 初始化段
     */
    createInitSegment(sps, pps, width, height) {
        const avcC = this._buildAvcC(sps, pps);

        // 逐个 box 构建，精确计算大小
        const ftyp = this._makeFtyp();
        const mvhd = this._makeMvhd();
        const tkhd = this._makeTkhd(width, height);
        const mdhd = this._makeMdhd();
        const hdlr = this._makeHdlr();
        const vmhd = this._makeVmhd();
        const dinf = this._makeDinf();
        const stbl = this._makeStbl(avcC);
        const minf = this._box('minf', vmhd, dinf, stbl);
        const mdia = this._box('mdia', mdhd, hdlr, minf);
        const trak = this._box('trak', tkhd, mdia);
        const mvex = this._makeMvex();
        const moov = this._box('moov', mvhd, trak, mvex);

        return this._concat(ftyp, moov);
    }

    /**
     * 创建媒体段（一个视频帧）
     */
    createMediaSegment(frameData, pts, isKeyFrame) {
        this.sequenceNumber++;
        const naluData = this._annexBToAvcc(frameData);
        const moof = this._makeMoof(pts, naluData.length, isKeyFrame);
        const mdat = this._makeMdat(naluData);
        return this._concat(moof, mdat);
    }

    // ========== Annex B → AVCC ==========

    _annexBToAvcc(data) {
        const nalus = [];
        let i = 0;
        const len = data.length;
        while (i < len) {
            let scLen = 0;
            if (i + 2 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) scLen = 3;
            else if (i + 3 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) scLen = 4;
            else { i++; continue; }

            const start = i + scLen;
            let end = len;
            for (let j = start + 1; j < len - 2; j++) {
                if (data[j] === 0 && data[j + 1] === 0 && (data[j + 2] === 1 || (j + 3 < len && data[j + 2] === 0 && data[j + 3] === 1))) {
                    end = j; break;
                }
            }
            nalus.push(data.slice(start, end));
            i = end;
        }
        if (nalus.length === 0) nalus.push(data);

        let total = 0;
        for (const n of nalus) total += 4 + n.length;
        const result = new Uint8Array(total);
        const dv = new DataView(result.buffer);
        let off = 0;
        for (const n of nalus) {
            dv.setUint32(off, n.length); off += 4;
            result.set(n, off); off += n.length;
        }
        return result;
    }

    // ========== avcC ==========

    _buildAvcC(sps, pps) {
        // avcC: ver(1) + profile(1) + compat(1) + level(1) + 0xFF(1) + 0xE1(1)
        //       + sps_len(2) + sps(N) + num_pps(1) + pps_len(2) + pps(N)
        const size = 6 + 2 + sps.length + 1 + 2 + pps.length;
        const buf = new Uint8Array(size);
        buf[0] = 1;               // version
        buf[1] = sps[1];          // profile
        buf[2] = sps[2];          // compat
        buf[3] = sps[3];          // level
        buf[4] = 0xFF;            // reserved + lengthSizeMinusOne=3
        buf[5] = 0xE1;            // reserved + numSPS=1
        buf[6] = (sps.length >> 8) & 0xFF;
        buf[7] = sps.length & 0xFF;
        buf.set(sps, 8);
        buf[8 + sps.length] = 1;  // numPPS=1
        buf[9 + sps.length] = (pps.length >> 8) & 0xFF;
        buf[10 + sps.length] = pps.length & 0xFF;
        buf.set(pps, 11 + sps.length);
        return this._box('avcC', buf);
    }

    // ========== Init Segment Boxes ==========

    _makeFtyp() {
        // ftyp: size(4) + 'ftyp'(4) + brand(4) + version(4) + brands(8) = 24
        // Actually: isom + 0 + isom + iso2 + avc1 = 24 bytes... no:
        // size(4) + ftyp(4) + major_brand(4) + minor_version(4) + compatible(4*3=12) = 28
        const buf = new Uint8Array(28);
        const dv = new DataView(buf.buffer);
        dv.setUint32(0, 28);       // size
        buf.set([0x69,0x73,0x6F,0x6D], 4);  // 'ftyp'
        buf.set([0x69,0x73,0x6F,0x6D], 8);  // 'isom'
        dv.setUint32(12, 0);       // minor version
        buf.set([0x69,0x73,0x6F,0x6D], 16); // 'isom'
        buf.set([0x69,0x73,0x6F,0x32], 20); // 'iso2'
        buf.set([0x61,0x76,0x63,0x31], 24); // 'avc1'
        return buf;
    }

    _makeMvhd() {
        // fullbox header(8) + version(1)+flags(3)+creation(4)+modification(4)
        // + timescale(4)+duration(4)+rate(4)+volume(2)+reserved(10)
        // + matrix(36)+pre_defined(24)+nextTrackId(4) = 108
        const buf = new Uint8Array(100); // content only (after 8-byte header)
        const dv = new DataView(buf.buffer);
        // version=0, flags=0 → all zeros, already 0
        dv.setUint32(4, 0);       // creation_time
        dv.setUint32(8, 0);       // modification_time
        dv.setUint32(12, 1000);   // timescale = 1000 (ms)
        dv.setUint32(16, 0);      // duration
        dv.setUint32(20, 0x00010000); // rate = 1.0
        dv.setUint16(24, 0x0100); // volume = 1.0
        // reserved 26-35: zeros
        // matrix (identity): 36-71
        dv.setUint32(36, 0x00010000);
        dv.setUint32(52, 0x00010000);
        dv.setUint32(68, 0x40000000);
        // pre_defined 72-95: zeros
        dv.setUint32(96, 2);      // next_track_ID
        return this._fullBox('mvhd', buf);
    }

    _makeTkhd(w, h) {
        // version(1)+flags(3)=4 + creation(4)+modification(4)+trackId(4)+reserved(4)
        // +duration(4)+reserved(8)+layer(2)+altGroup(2)+volume(2)+reserved(2)
        // +matrix(36)+width(4)+height(4) = 84 bytes content
        const buf = new Uint8Array(84);
        const dv = new DataView(buf.buffer);
        buf[0] = 0; // version
        buf[1] = 0; buf[2] = 0; buf[3] = 3; // flags = track_enabled | track_in_movie
        dv.setUint32(4, 0);   // creation
        dv.setUint32(8, 0);   // modification
        dv.setUint32(12, 1);  // track_ID = 1
        dv.setUint32(20, 0);  // duration
        // reserved 24-31: zeros
        // layer(32)=0, altGroup(34)=0, volume(36)=0, reserved(38)=0
        // matrix (identity) 40-75
        dv.setUint32(40, 0x00010000);
        dv.setUint32(52, 0x00010000);
        dv.setUint32(64, 0x40000000);
        dv.setUint32(76, w << 16);  // width 16.16
        dv.setUint32(80, h << 16);  // height 16.16
        return this._fullBox('tkhd', buf);
    }

    _makeMdhd() {
        const buf = new Uint8Array(24);
        const dv = new DataView(buf.buffer);
        // version=0, flags=0 (already 0)
        dv.setUint32(4, 0);    // creation
        dv.setUint32(8, 0);    // modification
        dv.setUint32(12, 1000); // timescale
        dv.setUint32(16, 0);   // duration
        dv.setUint16(20, 0x55C4); // language = und
        dv.setUint16(22, 0);   // pre_defined
        return this._fullBox('mdhd', buf);
    }

    _makeHdlr() {
        // version(1)+flags(3)+pre_defined(4)+handler_type(4)+reserved(12)+name
        const name = 'VideoHandler\0';
        const nameBytes = new Uint8Array(name.length);
        for (let i = 0; i < name.length; i++) nameBytes[i] = name.charCodeAt(i);
        const buf = new Uint8Array(4 + 4 + 4 + 12 + nameBytes.length);
        const dv = new DataView(buf.buffer);
        // version=0, flags=0 (already 0)
        dv.setUint32(4, 0);    // pre_defined
        buf.set([0x76,0x69,0x64,0x65], 8); // 'vide'
        // reserved 12-23: zeros
        buf.set(nameBytes, 24);
        return this._fullBox('hdlr', buf);
    }

    _makeVmhd() {
        const buf = new Uint8Array(12);
        buf[3] = 1; // flags = 1
        return this._fullBox('vmhd', buf);
    }

    _makeDinf() {
        const urlContent = new Uint8Array(4);
        urlContent[3] = 1; // flag = self-contained
        const urlBox = this._fullBox('url ', urlContent);

        const drefContent = new Uint8Array(8);
        const dv = new DataView(drefContent.buffer);
        dv.setUint32(4, 1); // entry_count = 1
        const drefBox = this._fullBox('dref', drefContent, urlBox);

        return this._box('dinf', drefBox);
    }

    _makeStbl(avcC) {
        // stsd
        const stsdContent = new Uint8Array(8);
        const sdv = new DataView(stsdContent.buffer);
        sdv.setUint32(4, 1); // entry_count = 1

        // avc1 sample entry: reserved(6)+dataRefIdx(2)+pre(2)+reserved(2)
        // +pre(12)+width(2)+height(2)+hRes(4)+vRes(4)+reserved(4)
        // +frameCount(2)+compressorName(32)+depth(2)+pre(2) = 78 bytes
        const avc1Content = new Uint8Array(78);
        const adv = new DataView(avc1Content.buffer);
        adv.setUint16(6, 1);              // data_ref_index = 1
        // width/height will be set by caller... wait, we already have avcC built
        // Actually avc1 doesn't need width/height to be accurate for MSE
        adv.setUint16(24, 0);             // width (can be 0, MSE reads from SPS)
        adv.setUint16(26, 0);             // height
        adv.setUint32(28, 0x00480000);    // h_res = 72dpi
        adv.setUint32(32, 0x00480000);    // v_res = 72dpi
        adv.setUint16(40, 1);             // frame_count = 1
        adv.setUint16(74, 0x0018);        // depth = 24
        adv.setInt16(76, -1);             // pre_defined = -1

        const avc1Box = this._box('avc1', avc1Content, avcC);
        const stsdBox = this._fullBox('stsd', stsdContent, avc1Box);

        // stts, stsc, stsz, stco (empty for fMP4)
        const empty8 = new Uint8Array(8);
        const empty12 = new Uint8Array(12);
        const stts = this._fullBox('stts', empty8);
        const stsc = this._fullBox('stsc', empty8);
        const stsz = this._fullBox('stsz', empty12);
        const stco = this._fullBox('stco', empty8);

        return this._box('stbl', stsdBox, stts, stsc, stsz, stco);
    }

    _makeMvex() {
        const trexContent = new Uint8Array(8);
        const dv = new DataView(trexContent.buffer);
        dv.setUint32(4, 1); // track_ID = 1
        return this._box('mvex', this._fullBox('trex', trexContent));
    }

    // ========== Media Segment ==========

    _makeMoof(pts, dataLength, isKeyFrame) {
        const mfhd = this._makeMfhd();
        const traf = this._makeTraf(pts, dataLength, isKeyFrame);
        return this._box('moof', mfhd, traf);
    }

    _makeMfhd() {
        const buf = new Uint8Array(8);
        const dv = new DataView(buf.buffer);
        dv.setUint32(4, this.sequenceNumber);
        return this._fullBox('mfhd', buf);
    }

    _makeTraf(pts, dataLength, isKeyFrame) {
        // tfhd: version(1)+flags(3)+trackId(4)+0(4) = 12 bytes content
        const tfhdBuf = new Uint8Array(12);
        const tfdv = new DataView(tfhdBuf.buffer);
        tfhdBuf[3] = 0x02; // flag: default-base-is-moof
        tfdv.setUint32(4, 1);  // track_ID
        tfdv.setUint32(8, 0);  // base_data_offset = 0 (moof base)
        const tfhd = this._fullBox('tfhd', tfhdBuf);

        // tfdt: version(1)+flags(3)+baseMediaDecodeTime(4) = 8 bytes content
        const tfdtBuf = new Uint8Array(8);
        new DataView(tfdtBuf.buffer).setUint32(4, Math.round(pts));
        const tfdt = this._fullBox('tfdt', tfdtBuf);

        // trun: ver+flags(4) + sampleCount(4) + dataOffset(4) + duration(4) + size(4) + firstFlags(4) = 24
        const trunBuf = new Uint8Array(24);
        const trdv = new DataView(trunBuf.buffer);
        trunBuf[0] = 0; // version
        trunBuf[1] = 0; trunBuf[2] = 0x0F; trunBuf[3] = 0x01; // flags
        trdv.setUint32(4, 1);       // sample_count
        // data_offset = moof总大小 + mdat header(8)
        // 先计算: moof(8) + mfhd(16) + traf_header(8) + tfhd(20) + tfdt(16) + trun(32) = 100
        trdv.setInt32(8, 100 + 8);  // data_offset
        trdv.setUint32(12, 33);     // sample_duration
        trdv.setUint32(16, dataLength); // sample_size
        trdv.setUint32(20, isKeyFrame ? 0x00000002 : 0x01010000); // sample_flags
        const trun = this._fullBox('trun', trunBuf);

        return this._box('traf', tfhd, tfdt, trun);
    }

    _makeMdat(data) {
        return this._box('mdat', data);
    }

    // ========== Helpers ==========

    _box(type, ...payloads) {
        const payload = this._concat(...payloads.filter(Boolean));
        const header = new Uint8Array(8);
        new DataView(header.buffer).setUint32(0, 8 + payload.byteLength);
        header.set(this._fourcc(type), 4);
        return this._concat(header, payload);
    }

    _fullBox(type, content, ...extra) {
        // fullbox: [size(4)][type(4)][content_with_version+flags...]
        // content[0..3] 必须是 version(1)+flags(3)
        const payload = this._concat(content, ...extra.filter(Boolean));
        const header = new Uint8Array(8);
        new DataView(header.buffer).setUint32(0, 8 + payload.byteLength);
        header.set(this._fourcc(type), 4);
        return this._concat(header, payload);
    }

    _fourcc(s) {
        const b = new Uint8Array(4);
        for (let i = 0; i < 4; i++) b[i] = s.charCodeAt(i);
        return b;
    }

    _concat(...arrays) {
        let len = 0;
        for (const a of arrays) if (a) len += a.byteLength;
        const r = new Uint8Array(len);
        let off = 0;
        for (const a of arrays) {
            if (a) { r.set(a, off); off += a.byteLength; }
        }
        return r;
    }
}

if (typeof window !== 'undefined') {
    window.MP4Remuxer = MP4Remuxer;
}
