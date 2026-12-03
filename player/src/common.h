// Portable parts of the player: placement math (SPEC 5.3), a small JSON reader, config v1 parsing
// (SPEC 3.7) and the embedded payload reader (SPEC 3.6). No Win32 graphics here, so the test
// executable can include it directly.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace vss {

// ---------------------------------------------------------------- placement (SPEC 5.3)
struct RectF { double x = 0, y = 0, w = 0, h = 0; };
enum class Fit { Cover, Contain, Stretch };

inline RectF placeItem(double W, double H, double w, double h, Fit fit, double zoom, double offX, double offY) {
    double bw, bh;
    if (fit == Fit::Stretch || w <= 0 || h <= 0) { bw = W; bh = H; }
    else {
        const double s = fit == Fit::Cover ? std::max(W / w, H / h) : std::min(W / w, H / h);
        bw = w * s; bh = h * s;
    }
    double x = (W - bw) / 2, y = (H - bh) / 2;
    const double cx = W / 2, cy = H / 2;
    x = cx + (x - cx) * zoom; y = cy + (y - cy) * zoom;
    bw *= zoom; bh *= zoom;
    x += offX * W; y += offY * H;
    return { x, y, bw, bh };
}

inline std::optional<Fit> parseFit(const std::string& s) {
    if (s == "cover") return Fit::Cover;
    if (s == "contain") return Fit::Contain;
    if (s == "stretch") return Fit::Stretch;
    return std::nullopt;
}

// ---------------------------------------------------------------- JSON
struct Json {
    enum class T { Null, Bool, Num, Str, Arr, Obj } t = T::Null;
    bool b = false; double n = 0; std::string s;
    std::vector<Json> a; std::map<std::string, Json> o;
    const Json* get(const std::string& k) const {
        if (t != T::Obj) return nullptr;
        auto it = o.find(k); return it == o.end() ? nullptr : &it->second;
    }
    bool isNum() const { return t == T::Num; }
    bool isStr() const { return t == T::Str; }
    bool isBool() const { return t == T::Bool; }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& src) : p_(src.data()), e_(src.data() + src.size()) {
        if (e_ - p_ >= 3 && (unsigned char)p_[0] == 0xEF && (unsigned char)p_[1] == 0xBB && (unsigned char)p_[2] == 0xBF) p_ += 3;
    }
    bool parse(Json& out) { ws(); if (!value(out, 0)) return false; ws(); return p_ == e_; }
private:
    const char* p_; const char* e_;
    void ws() { while (p_ < e_ && (*p_ == ' ' || *p_ == '\t' || *p_ == '\n' || *p_ == '\r')) ++p_; }
    bool lit(const char* w) { size_t n = strlen(w); if ((size_t)(e_ - p_) < n || memcmp(p_, w, n)) return false; p_ += n; return true; }
    static void utf8(std::string& s, uint32_t c) {
        if (c < 0x80) s += (char)c;
        else if (c < 0x800) { s += (char)(0xC0 | (c >> 6)); s += (char)(0x80 | (c & 0x3F)); }
        else if (c < 0x10000) { s += (char)(0xE0 | (c >> 12)); s += (char)(0x80 | ((c >> 6) & 0x3F)); s += (char)(0x80 | (c & 0x3F)); }
        else { s += (char)(0xF0 | (c >> 18)); s += (char)(0x80 | ((c >> 12) & 0x3F)); s += (char)(0x80 | ((c >> 6) & 0x3F)); s += (char)(0x80 | (c & 0x3F)); }
    }
    bool hex4(uint32_t& v) {
        if (e_ - p_ < 4) return false; v = 0;
        for (int i = 0; i < 4; ++i) { char c = *p_++; v <<= 4;
            if (c >= '0' && c <= '9') v |= c - '0'; else if (c >= 'a' && c <= 'f') v |= c - 'a' + 10;
            else if (c >= 'A' && c <= 'F') v |= c - 'A' + 10; else return false; }
        return true;
    }
    bool str(std::string& s) {
        if (p_ >= e_ || *p_ != '"') return false; ++p_;
        while (p_ < e_ && *p_ != '"') {
            char c = *p_++;
            if ((unsigned char)c < 0x20) return false;
            if (c != '\\') { s += c; continue; }
            if (p_ >= e_) return false;
            char x = *p_++;
            switch (x) {
            case '"': s += '"'; break; case '\\': s += '\\'; break; case '/': s += '/'; break;
            case 'b': s += '\b'; break; case 'f': s += '\f'; break; case 'n': s += '\n'; break;
            case 'r': s += '\r'; break; case 't': s += '\t'; break;
            case 'u': { uint32_t c1; if (!hex4(c1)) return false;
                if (c1 >= 0xD800 && c1 < 0xDC00 && e_ - p_ >= 6 && p_[0] == '\\' && p_[1] == 'u') {
                    p_ += 2; uint32_t c2; if (!hex4(c2)) return false;
                    c1 = 0x10000 + ((c1 - 0xD800) << 10) + (c2 - 0xDC00); }
                utf8(s, c1); break; }
            default: return false;
            }
        }
        if (p_ >= e_) return false; ++p_; return true;
    }
    bool value(Json& v, int depth) {
        if (depth > 64 || p_ >= e_) return false;
        char c = *p_;
        if (c == '{') {
            ++p_; v.t = Json::T::Obj; ws();
            if (p_ < e_ && *p_ == '}') { ++p_; return true; }
            for (;;) { ws(); std::string k; if (!str(k)) return false; ws();
                if (p_ >= e_ || *p_ != ':') return false; ++p_; ws();
                Json child; if (!value(child, depth + 1)) return false; v.o[k] = std::move(child); ws();
                if (p_ < e_ && *p_ == ',') { ++p_; continue; }
                if (p_ < e_ && *p_ == '}') { ++p_; return true; }
                return false; }
        }
        if (c == '[') {
            ++p_; v.t = Json::T::Arr; ws();
            if (p_ < e_ && *p_ == ']') { ++p_; return true; }
            for (;;) { ws(); Json child; if (!value(child, depth + 1)) return false; v.a.push_back(std::move(child)); ws();
                if (p_ < e_ && *p_ == ',') { ++p_; continue; }
                if (p_ < e_ && *p_ == ']') { ++p_; return true; }
                return false; }
        }
        if (c == '"') { v.t = Json::T::Str; return str(v.s); }
        if (lit("true")) { v.t = Json::T::Bool; v.b = true; return true; }
        if (lit("false")) { v.t = Json::T::Bool; v.b = false; return true; }
        if (lit("null")) { v.t = Json::T::Null; return true; }
        const char* st = p_;
        if (p_ < e_ && *p_ == '-') ++p_;
        while (p_ < e_ && ((*p_ >= '0' && *p_ <= '9') || *p_ == '.' || *p_ == 'e' || *p_ == 'E' || *p_ == '+' || *p_ == '-')) ++p_;
        if (p_ == st) return false;
        std::string num(st, p_);
        char* end = nullptr; v.n = strtod(num.c_str(), &end);
        if (!end || *end) return false;
        v.t = Json::T::Num; return std::isfinite(v.n);
    }
};

inline bool parseJson(const std::string& src, Json& out) { return JsonParser(src).parse(out); }

// ---------------------------------------------------------------- config v1 (SPEC 3.7)
enum class Monitors { Replicate, Span, PrimaryOnly };

struct Item {
    bool video = false;
    std::string file;
    double durationSec = 8;
    Fit fit = Fit::Cover;
    double zoom = 1, offsetX = 0, offsetY = 0;
    bool kenBurns = false;
    int repeat = 1;
    bool muted = true;
};

struct Config {
    std::string name = "Default", vendor = "Contoso", version = "1.0.0";
    Monitors monitors = Monitors::Replicate;
    bool shuffle = false;
    uint32_t background = 0x000000;
    bool fade = true; int fadeMs = 800;
    bool audio = false; double volume = 0.5; bool audioPrimaryOnly = true;
    int moveThresholdPx = 10, graceMs = 750;
    std::vector<Item> items;
    std::vector<std::string> warnings;
};

// Media paths must stay inside media/ (same rule as the web validator).
inline bool safeMediaPath(const std::string& p) {
    if (p.size() < 7 || p.size() > 134 || p.compare(0, 6, "media/") != 0) return false;
    if (p.find("..") != std::string::npos) return false;
    for (size_t i = 6; i < p.size(); ++i) {
        char c = p[i];
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                  c == ' ' || c == '.' || c == '_' || c == '(' || c == ')' || c == '-';
        if (!ok) return false;
    }
    return true;
}

inline double numOr(const Json* j, double def, double lo, double hi) {
    if (!j || !j->isNum() || j->n < lo || j->n > hi) return def;
    return j->n;
}

inline bool parseConfig(const std::string& text, Config& c, std::string& err) {
    Json root;
    if (!parseJson(text, root) || root.t != Json::T::Obj) { err = "config.json is not valid JSON"; return false; }
    const Json* schema = root.get("schema");
    if (!schema || !schema->isNum() || schema->n != 1) { err = "config.json schema is not 1"; return false; }
    if (auto j = root.get("name"); j && j->isStr()) c.name = j->s;
    if (auto j = root.get("vendor"); j && j->isStr()) c.vendor = j->s;
    if (auto j = root.get("version"); j && j->isStr()) c.version = j->s;
    if (auto j = root.get("monitors"); j && j->isStr()) {
        if (j->s == "span") c.monitors = Monitors::Span;
        else if (j->s == "primaryOnly") c.monitors = Monitors::PrimaryOnly;
    }
    if (auto j = root.get("shuffle"); j && j->isBool()) c.shuffle = j->b;
    if (auto j = root.get("background"); j && j->isStr() && j->s.size() == 7 && j->s[0] == '#')
        c.background = (uint32_t)strtoul(j->s.c_str() + 1, nullptr, 16);
    if (auto t = root.get("transition")) {
        if (auto j = t->get("type"); j && j->isStr()) c.fade = j->s == "fade";
        c.fadeMs = (int)numOr(t->get("durationMs"), 800, 0, 10000);
    }
    if (auto a = root.get("audio")) {
        if (auto j = a->get("enabled"); j && j->isBool()) c.audio = j->b;
        c.volume = numOr(a->get("volume"), 0.5, 0, 1);
        if (auto j = a->get("primaryOnly"); j && j->isBool()) c.audioPrimaryOnly = j->b;
    }
    if (auto x = root.get("exit")) {
        c.moveThresholdPx = (int)numOr(x->get("mouseMoveThresholdPx"), 10, 0, 1000);
        c.graceMs = (int)numOr(x->get("graceMs"), 750, 0, 10000);
    }
    double defDur = 8; Fit defFit = Fit::Cover;
    if (auto d = root.get("defaults")) {
        defDur = numOr(d->get("imageDurationSec"), 8, 1, 3600);
        if (auto j = d->get("fit"); j && j->isStr()) if (auto f = parseFit(j->s)) defFit = *f;
    }
    const Json* items = root.get("items");
    if (!items || items->t != Json::T::Arr) { err = "config.json has no items array"; return false; }
    for (size_t i = 0; i < items->a.size(); ++i) {
        const Json& it = items->a[i];
        const Json* type = it.get("type"); const Json* file = it.get("file");
        if (!type || !type->isStr() || (type->s != "image" && type->s != "video")) { c.warnings.push_back("item " + std::to_string(i) + ": bad type, skipped"); continue; }
        if (!file || !file->isStr() || !safeMediaPath(file->s)) { c.warnings.push_back("item " + std::to_string(i) + ": bad file path, skipped"); continue; }
        Item m; m.video = type->s == "video"; m.file = file->s; m.fit = defFit; m.durationSec = defDur;
        if (auto j = it.get("fit"); j && j->isStr()) if (auto f = parseFit(j->s)) m.fit = *f;
        m.zoom = numOr(it.get("zoom"), 1, 1, 10);
        m.offsetX = numOr(it.get("offsetX"), 0, -1, 1);
        m.offsetY = numOr(it.get("offsetY"), 0, -1, 1);
        if (!m.video) {
            m.durationSec = numOr(it.get("durationSec"), defDur, 1, 3600);
            if (auto j = it.get("kenBurns"); j && j->isBool()) m.kenBurns = j->b;
        } else {
            m.repeat = (int)numOr(it.get("repeat"), 1, 1, 1000);
            if (auto j = it.get("muted"); j && j->isBool()) m.muted = j->b;
        }
        c.items.push_back(m);
    }
    return true;
}

// ---------------------------------------------------------------- payload (SPEC 3.6)
constexpr char kMagic[8] = { 'V','S','S','P','A','Y','L','D' };
constexpr size_t kTrailer = 32;

inline uint16_t rd16(const uint8_t* p) { return (uint16_t)(p[0] | (p[1] << 8)); }
inline uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }
inline uint64_t rd64(const uint8_t* p) { return (uint64_t)rd32(p) | ((uint64_t)rd32(p + 4) << 32); }

struct ZipEntry { std::string name; uint64_t dataOffset = 0; uint64_t size = 0; };

struct Payload {
    uint64_t offset = 0, length = 0;          // absolute ZIP position in the file
    std::vector<uint8_t> trailer, centralDir; // hashed for the cache folder name
    std::vector<ZipEntry> entries;
};

class FileReader {
public:
    explicit FileReader(const std::filesystem::path& p) : f_(p, std::ios::binary) {
        if (f_) { f_.seekg(0, std::ios::end); size_ = (uint64_t)f_.tellg(); }
    }
    bool ok() const { return (bool)f_; }
    uint64_t size() const { return size_; }
    bool read(uint64_t off, void* dst, size_t n) {
        if (off + n > size_ || off + n < off) return false;
        f_.clear(); f_.seekg((std::streamoff)off); f_.read((char*)dst, (std::streamsize)n);
        if ((size_t)f_.gcount() != n) return false;
        if (maskEnd_ > maskStart_) { // payload version 2: undo the mask (DECISIONS D9)
            uint8_t* d = (uint8_t*)dst;
            const uint64_t a = std::max(off, maskStart_), b = std::min(off + n, maskEnd_);
            for (uint64_t i = a; i < b; ++i) d[i - off] ^= maskByte(i - maskStart_);
        }
        return true;
    }
    void setMask(uint64_t start, uint64_t end) { maskStart_ = start; maskEnd_ = end; }
    static uint8_t maskByte(uint64_t i) { return (uint8_t)((i * 167u + 0x5Au) & 0xFFu); }
private:
    std::ifstream f_; uint64_t size_ = 0, maskStart_ = 0, maskEnd_ = 0;
};

// Returns the absolute offset where the trailer starts, or 0 if none. Handles an unsigned file
// (trailer at EOF) and a file signed after assembly (trailer before the certificate table, which
// may be preceded by up to 7 bytes of alignment padding).
inline uint64_t findTrailer(FileReader& f) {
    const uint64_t n = f.size();
    if (n < kTrailer) return 0;
    uint8_t t[kTrailer];
    if (f.read(n - kTrailer, t, kTrailer) && memcmp(t, kMagic, 8) == 0) return n - kTrailer;
    uint8_t dos[64];
    if (!f.read(0, dos, 64) || dos[0] != 'M' || dos[1] != 'Z') return 0;
    const uint32_t pe = rd32(dos + 0x3C);
    uint8_t hdr[4 + 20 + 2];
    if (!f.read(pe, hdr, sizeof hdr) || memcmp(hdr, "PE\0\0", 4) != 0) return 0;
    const uint16_t magic = rd16(hdr + 24);
    const uint64_t ddBase = pe + 24 + (magic == 0x20b ? 112 : 96);
    uint8_t sec[8];
    if (!f.read(ddBase + 4 * 8, sec, 8)) return 0;
    const uint32_t certOff = rd32(sec), certSize = rd32(sec + 4);
    if (!certOff || !certSize || certOff < kTrailer || certOff > n) return 0;
    // Signed player (DECISIONS D9): [trailer][zip] sit inside an extra certificate in the PKCS#7,
    // after the original certificates, so the trailer is in the first part of the table. A match
    // must point at the bytes right after itself and stay inside the table.
    {
        const uint64_t end = std::min<uint64_t>((uint64_t)certOff + certSize, n);
        const size_t scan = (size_t)std::min<uint64_t>(end - certOff, 256 * 1024);
        std::vector<uint8_t> buf(scan);
        if (scan >= kTrailer && f.read(certOff, buf.data(), scan))
            for (size_t i = 0; i + kTrailer <= scan; ++i)
                if (buf[i] == kMagic[0] && memcmp(&buf[i], kMagic, 8) == 0) {
                    const uint64_t at = certOff + i, off = rd64(&buf[i] + 16), len = rd64(&buf[i] + 24);
                    if (off == at + kTrailer && len <= end - off) return at;
                }
    }
    for (uint32_t pad = 0; pad < 8 && certOff >= kTrailer + pad; ++pad) {
        const uint64_t at = certOff - pad - kTrailer;
        if (f.read(at, t, kTrailer) && memcmp(t, kMagic, 8) == 0) return at;
    }
    return 0;
}

inline bool readPayload(FileReader& f, Payload& p, std::string& err) {
    const uint64_t at = findTrailer(f);
    if (!at) { err = "no embedded payload"; return false; }
    p.trailer.resize(kTrailer);
    if (!f.read(at, p.trailer.data(), kTrailer)) { err = "trailer unreadable"; return false; }
    const uint32_t ver = rd32(p.trailer.data() + 8);
    if (ver != 1 && ver != 2) { err = "payload version not supported"; return false; }
    p.offset = rd64(p.trailer.data() + 16); p.length = rd64(p.trailer.data() + 24);
    const bool after = p.offset == at + kTrailer; // D9 layout: zip follows the trailer
    if (p.length < 22 || p.offset + p.length < p.offset || p.offset + p.length > (after ? f.size() : at)) { err = "payload bounds invalid"; return false; }
    if (ver == 2) f.setMask(p.offset, p.offset + p.length);
    // End of central directory: search the last 64 KiB + 22 bytes of the ZIP.
    const uint64_t tail = std::min<uint64_t>(p.length, 65535 + 22);
    std::vector<uint8_t> buf((size_t)tail);
    if (!f.read(p.offset + p.length - tail, buf.data(), buf.size())) { err = "zip tail unreadable"; return false; }
    int64_t eocd = -1;
    for (int64_t i = (int64_t)buf.size() - 22; i >= 0; --i)
        if (rd32(&buf[(size_t)i]) == 0x06054b50) { eocd = i; break; }
    if (eocd < 0) { err = "zip end record missing"; return false; }
    const uint8_t* e = &buf[(size_t)eocd];
    const uint16_t count = rd16(e + 10);
    const uint32_t cdSize = rd32(e + 12), cdOff = rd32(e + 16);
    if ((uint64_t)cdOff + cdSize > p.length) { err = "central directory out of bounds"; return false; }
    p.centralDir.resize(cdSize);
    if (cdSize && !f.read(p.offset + cdOff, p.centralDir.data(), cdSize)) { err = "central directory unreadable"; return false; }
    size_t pos = 0;
    for (uint16_t i = 0; i < count; ++i) {
        if (pos + 46 > p.centralDir.size()) { err = "central directory truncated"; return false; }
        const uint8_t* c = &p.centralDir[pos];
        if (rd32(c) != 0x02014b50) { err = "central directory corrupt"; return false; }
        const uint16_t method = rd16(c + 10);
        const uint32_t csize = rd32(c + 20), usize = rd32(c + 24);
        const uint16_t nl = rd16(c + 28), xl = rd16(c + 30), cl = rd16(c + 32);
        const uint32_t lho = rd32(c + 42);
        if (pos + 46 + nl > p.centralDir.size()) { err = "entry name truncated"; return false; }
        std::string name((const char*)c + 46, nl);
        pos += 46 + nl + xl + cl;
        if (!name.empty() && name.back() == '/') continue; // directory entry
        if (method != 0 || csize != usize) { err = "entry " + name + " is compressed (STORE expected)"; return false; }
        if (name != "config.json" && !safeMediaPath(name)) { err = "unsafe entry name " + name; return false; }
        uint8_t lh[30];
        if (!f.read(p.offset + lho, lh, 30) || rd32(lh) != 0x04034b50) { err = "local header bad for " + name; return false; }
        ZipEntry z; z.name = name; z.size = usize;
        z.dataOffset = p.offset + lho + 30 + rd16(lh + 26) + rd16(lh + 28);
        if (z.dataOffset + z.size > p.offset + p.length) { err = "entry " + name + " out of bounds"; return false; }
        p.entries.push_back(z);
    }
    return true;
}

} // namespace vss
