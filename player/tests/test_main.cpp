// Player unit tests: placement math against the shared golden file (SPEC 5.3), config parsing,
// and the embedded payload reader for unsigned and signed-after-assembly layouts (SPEC 3.6).
// Usage: player_tests <preview-math.json> <dir with Sample.scr from tests/make-sample.mts>
#include "../src/common.h"
#include <cstdio>
#include <iostream>
#include <sstream>

using namespace vss;
static int failures = 0;
#define CHECK(c) do { if (!(c)) { ++failures; std::cerr << "FAIL " << __LINE__ << ": " #c "\n"; } } while (0)

static std::string slurp(const std::filesystem::path& p) {
    std::ifstream f(p, std::ios::binary); std::stringstream s; s << f.rdbuf(); return s.str();
}

static void testGolden(const std::filesystem::path& p) {
    Json g; CHECK(parseJson(slurp(p), g));
    const double tol = g.get("tolerancePx") ? g.get("tolerancePx")->n : 0.01;
    const Json* cases = g.get("cases"); CHECK(cases && cases->t == Json::T::Arr);
    if (!cases) return;
    int n = 0;
    for (auto& c : cases->a) {
        auto f = parseFit(c.get("fit")->s); CHECK(f.has_value());
        RectF r = placeItem(c.get("W")->n, c.get("H")->n, c.get("w")->n, c.get("h")->n, *f,
                            c.get("zoom")->n, c.get("offsetX")->n, c.get("offsetY")->n);
        const Json* e = c.get("expect");
        bool ok = std::abs(r.x - e->get("x")->n) <= tol && std::abs(r.y - e->get("y")->n) <= tol &&
                  std::abs(r.w - e->get("w")->n) <= tol && std::abs(r.h - e->get("h")->n) <= tol;
        if (!ok) std::cerr << "golden case " << n << " got " << r.x << "," << r.y << " " << r.w << "x" << r.h << "\n";
        CHECK(ok); ++n;
    }
    std::cout << "golden: " << n << " cases\n";
}

static void testJsonAndConfig() {
    Json j;
    CHECK(parseJson("{\"a\":[1,2.5,-3e2],\"s\":\"x\\u00e9\\n\",\"t\":true,\"n\":null}", j));
    CHECK(j.get("a")->a.size() == 3 && j.get("a")->a[2].n == -300);
    CHECK(j.get("s")->s == "x\xC3\xA9\n");
    CHECK(!parseJson("{\"a\":1,}", j));
    CHECK(!parseJson("[1 2]", j));
    CHECK(parseJson("\xEF\xBB\xBF{\"vendor\":\"Contoso\"}", j)); // BOM from PowerShell
    Config c; std::string err;
    const char* cfg = R"({"schema":1,"name":"N","monitors":"span","background":"#102030",
      "transition":{"type":"fade","durationMs":500},"exit":{"mouseMoveThresholdPx":20,"graceMs":100},
      "defaults":{"imageDurationSec":5,"fit":"contain"},
      "items":[{"type":"image","file":"media/a.jpg"},
               {"type":"video","file":"media/b.mp4","fit":"stretch","repeat":3,"muted":false},
               {"type":"image","file":"../evil.jpg"},
               {"type":"gif","file":"media/c.gif"}]})";
    CHECK(parseConfig(cfg, c, err));
    CHECK(c.name == "N" && c.monitors == Monitors::Span && c.background == 0x102030 && c.fadeMs == 500);
    CHECK(c.items.size() == 2 && c.warnings.size() == 2);
    CHECK(c.items[0].fit == Fit::Contain && c.items[0].durationSec == 5);
    CHECK(c.items[1].video && c.items[1].repeat == 3 && !c.items[1].muted && c.items[1].fit == Fit::Stretch);
    Config bad; CHECK(!parseConfig("{\"schema\":2,\"items\":[]}", bad, err));
    CHECK(!safeMediaPath("media/../x.jpg") && !safeMediaPath("media/a\\b.jpg") && safeMediaPath("media/My photo (1).jpg"));
}

static void checkPayload(const std::filesystem::path& p, const std::string& label) {
    FileReader f(p); CHECK(f.ok());
    Payload pl; std::string err;
    bool ok = readPayload(f, pl, err);
    if (!ok) std::cerr << label << ": " << err << "\n";
    CHECK(ok);
    bool hasCfg = false;
    for (auto& e : pl.entries) if (e.name == "config.json") {
        hasCfg = true;
        std::string text(e.size, '\0'); CHECK(f.read(e.dataOffset, text.data(), text.size()));
        Config c; std::string cerr; CHECK(parseConfig(text, c, cerr)); CHECK(!c.items.empty());
    }
    CHECK(hasCfg);
    std::cout << label << ": " << pl.entries.size() << " entries\n";
}

// Rebuild Sample.scr's payload behind a minimal PE32+ header that has a certificate table after
// the trailer (with 4 bytes of alignment padding), like a file signed after assembly.
static std::filesystem::path makeSigned(const std::filesystem::path& sample, const std::filesystem::path& out) {
    std::string s = slurp(sample);
    FileReader f(sample); Payload pl; std::string err; readPayload(f, pl, err);
    std::string zip = s.substr((size_t)pl.offset, (size_t)pl.length);
    std::string pe(1024, '\0');
    pe[0] = 'M'; pe[1] = 'Z';
    auto put32 = [](std::string& b, size_t at, uint32_t v) { for (int i = 0; i < 4; ++i) b[at + i] = (char)((v >> (8 * i)) & 0xFF); };
    auto put64 = [&](std::string& b, size_t at, uint64_t v) { put32(b, at, (uint32_t)v); put32(b, at + 4, (uint32_t)(v >> 32)); };
    put32(pe, 0x3C, 0x80);
    memcpy(&pe[0x80], "PE\0\0", 4);
    pe[0x80 + 24] = 0x0b; pe[0x80 + 25] = 0x02; // PE32+
    std::string trailer(kTrailer, '\0');
    memcpy(&trailer[0], kMagic, 8); put32(trailer, 8, 1);
    put64(trailer, 16, pe.size()); put64(trailer, 24, zip.size());
    std::string pad(4, '\0'), cert(16, 'C');
    const uint64_t certOff = pe.size() + zip.size() + trailer.size() + pad.size();
    const size_t dd = 0x80 + 24 + 112 + 4 * 8;
    put32(pe, dd, (uint32_t)certOff); put32(pe, dd + 4, (uint32_t)cert.size());
    std::ofstream o(out, std::ios::binary); o << pe << zip << trailer << pad << cert;
    return out;
}

int main(int argc, char** argv) {
    if (argc < 3) { std::cerr << "usage: player_tests <golden.json> <out dir>\n"; return 2; }
    testGolden(argv[1]);
    testJsonAndConfig();
    std::filesystem::path dir = argv[2], sample = dir / "Sample.scr";
    if (std::filesystem::exists(sample)) {
        checkPayload(sample, "unsigned");
        checkPayload(makeSigned(sample, dir / "Sample-signed.scr"), "signed");
        // Real signed stub with the payload inside the certificate table (CI step, D9).
        if (std::filesystem::exists(dir / "SampleSigned.scr")) checkPayload(dir / "SampleSigned.scr", "signed, payload in cert table");
        // A file with no payload must be rejected cleanly.
        std::filesystem::path plain = dir / "plain.bin";
        { std::ofstream o(plain, std::ios::binary); o << std::string(4096, 'x'); }
        FileReader f(plain); Payload pl; std::string err; CHECK(!readPayload(f, pl, err));
    } else { std::cerr << "Sample.scr missing in " << dir << "\n"; ++failures; }
    std::cout << (failures ? "FAILED " : "OK ") << failures << "\n";
    return failures ? 1 : 0;
}
