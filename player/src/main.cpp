// Video Screensaver player (SPEC section 3). One D3D11 device, one D2D device, a flip model swap
// chain per window. Images: WIC -> D2D bitmap. Video: one IMFMediaEngine in frame server mode whose
// frames are copied into a D3D11 texture shared by every window (replicate mode stays in sync).
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shlobj.h>
#include <shellapi.h>
#include <bcrypt.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <d2d1_1.h>
#include <dwrite.h>
#include <wincodec.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfmediaengine.h>
#include <mfreadwrite.h>
#include <wrl/client.h>
#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <random>
#include "common.h"
#include "../res/resource.h"
#include "version.h"

using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;
using namespace vss;


// ---------------------------------------------------------------- utilities
static std::wstring widen(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring w(n, L'\0'); MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n); return w;
}
static std::string narrow(const std::wstring& w) {
    if (w.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0'); WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr); return s;
}
static fs::path knownFolder(REFKNOWNFOLDERID id) {
    PWSTR p = nullptr; fs::path r;
    if (SUCCEEDED(SHGetKnownFolderPath(id, 0, nullptr, &p))) r = p;
    CoTaskMemFree(p); return r;
}
static fs::path selfPath() {
    std::wstring buf(32768, L'\0');
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), (DWORD)buf.size());
    buf.resize(n); return buf;
}
static bool readFile(const fs::path& p, std::string& out) {
    std::ifstream f(p, std::ios::binary); if (!f) return false;
    out.assign(std::istreambuf_iterator<char>(f), {}); return true;
}
static std::string hrText(HRESULT hr) {
    char b[32]; snprintf(b, sizeof b, "0x%08lX", (unsigned long)hr); return b;
}

// ---------------------------------------------------------------- log (SPEC 3.8)
static fs::path g_logPath;
static void logLine(const char* fmt, ...) {
    if (g_logPath.empty()) return;
    std::error_code ec;
    if (fs::exists(g_logPath, ec) && fs::file_size(g_logPath, ec) > 1024 * 1024) {
        fs::path old = g_logPath; old += L".1";
        fs::remove(old, ec); fs::rename(g_logPath, old, ec);
    }
    FILE* f = _wfopen(g_logPath.c_str(), L"ab"); if (!f) return;
    SYSTEMTIME st; GetLocalTime(&st);
    fprintf(f, "%04d-%02d-%02d %02d:%02d:%02d.%03d [%lu] ", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds, GetCurrentProcessId());
    va_list ap; va_start(ap, fmt); vfprintf(f, fmt, ap); va_end(ap);
    fputs("\r\n", f); fclose(f);
}

// ---------------------------------------------------------------- content sources (SPEC 3.5)
struct Content {
    bool found = false;
    std::string source;      // human readable
    fs::path baseDir;        // folder that holds config.json and media/
    Config cfg;
    std::string error;
};

static std::wstring resString(UINT id, const wchar_t* def) {
    const wchar_t* p = nullptr;
    int n = LoadStringW(GetModuleHandleW(nullptr), id, (LPWSTR)&p, 0);
    return n > 0 ? std::wstring(p, n) : std::wstring(def);
}

static bool loadConfigAt(const fs::path& dir, Content& c, const std::string& label) {
    std::string text; std::error_code ec;
    if (!fs::exists(dir / L"config.json", ec) || !readFile(dir / L"config.json", text)) return false;
    std::string err;
    if (!parseConfig(text, c.cfg, err)) { c.error = label + ": " + err; logLine("%s", c.error.c_str()); return false; }
    c.found = true; c.source = label; c.baseDir = dir;
    for (auto& w : c.cfg.warnings) logLine("config warning: %s", w.c_str());
    return true;
}

static std::string sha256Hex(const std::vector<uint8_t>& a, const std::vector<uint8_t>& b) {
    BCRYPT_ALG_HANDLE alg = nullptr; BCRYPT_HASH_HANDLE h = nullptr; uint8_t out[32] = {};
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0) {
        if (BCryptCreateHash(alg, &h, nullptr, 0, nullptr, 0, 0) == 0) {
            BCryptHashData(h, (PUCHAR)a.data(), (ULONG)a.size(), 0);
            if (!b.empty()) BCryptHashData(h, (PUCHAR)b.data(), (ULONG)b.size(), 0);
            BCryptFinishHash(h, out, 32, 0); BCryptDestroyHash(h);
        }
        BCryptCloseAlgorithmProvider(alg, 0);
    }
    std::string s; char x[3];
    for (int i = 0; i < 16; ++i) { snprintf(x, 3, "%02x", out[i]); s += x; }
    return s;
}

static bool extractEmbedded(Content& c, const fs::path& cacheRoot) {
    FileReader f(selfPath());
    if (!f.ok()) return false;
    Payload p; std::string err;
    if (!readPayload(f, p, err)) { logLine("embedded: %s", err.c_str()); return false; }
    std::error_code ec;
    const fs::path dir = cacheRoot / widen(sha256Hex(p.trailer, p.centralDir));
    fs::create_directories(dir / L"media", ec);
    std::vector<char> buf(1 << 20);
    for (auto& e : p.entries) {
        fs::path out = dir / widen(e.name); out.make_preferred();
        if (fs::exists(out, ec) && fs::file_size(out, ec) == e.size) continue;
        fs::path tmp = out; tmp += L".part";
        std::ofstream o(tmp, std::ios::binary | std::ios::trunc);
        if (!o) { logLine("cache: cannot write %s", narrow(tmp.wstring()).c_str()); return false; }
        uint64_t left = e.size, off = e.dataOffset;
        while (left) {
            size_t n = (size_t)std::min<uint64_t>(left, buf.size());
            if (!f.read(off, buf.data(), n)) { logLine("cache: read failed for %s", e.name.c_str()); return false; }
            o.write(buf.data(), (std::streamsize)n); off += n; left -= n;
        }
        o.close();
        fs::rename(tmp, out, ec);
        if (ec) { logLine("cache: rename failed for %s", e.name.c_str()); return false; }
    }
    fs::last_write_time(dir, fs::file_time_type::clock::now(), ec);
    // Remove other cache folders not used for 30 days.
    for (auto& d : fs::directory_iterator(cacheRoot, ec)) {
        if (!d.is_directory() || d.path() == dir) continue;
        auto age = fs::file_time_type::clock::now() - fs::last_write_time(d.path(), ec);
        if (!ec && age > std::chrono::hours(24 * 30)) fs::remove_all(d.path(), ec);
    }
    return loadConfigAt(dir, c, "embedded payload");
}

static Content findContent(const fs::path& appData) {
    Content c;
    const fs::path self = selfPath();
    // 1. sidecar folder <scr folder>\<scr basename>.content
    fs::path side = self.parent_path() / (self.stem().wstring() + L".content");
    if (loadConfigAt(side, c, "sidecar folder " + narrow(side.wstring()))) return c;
    // 2. machine content in ProgramData; vendor/name from the string table or stub.json
    std::wstring vendor = resString(IDS_VENDOR, L"Contoso"), name = resString(IDS_NAME, L"Default");
    std::string sj;
    if (readFile(self.parent_path() / L"stub.json", sj)) {
        Json j;
        if (parseJson(sj, j)) {
            if (auto v = j.get("vendor"); v && v->isStr()) vendor = widen(v->s);
            if (auto v = j.get("name"); v && v->isStr()) name = widen(v->s);
        }
    }
    fs::path machine = knownFolder(FOLDERID_ProgramData) / vendor / L"Screensaver" / name;
    if (loadConfigAt(machine, c, "machine folder " + narrow(machine.wstring()))) return c;
    // 3. embedded payload
    if (extractEmbedded(c, appData / L"cache")) return c;
    if (c.error.empty()) c.error = "no content found (no sidecar folder, no machine folder, no embedded payload)";
    return c;
}

// ---------------------------------------------------------------- graphics
struct Visual {               // something that can be drawn: an image or the current video frame
    ComPtr<ID2D1Bitmap1> bmp;
    double w = 0, h = 0;
    const Item* item = nullptr;
};

struct OutWindow {
    HWND hwnd = nullptr;
    bool black = false;       // primaryOnly: secondary monitors stay black
    bool primary = false;
    ComPtr<IDXGISwapChain1> swap;
    ComPtr<ID2D1DeviceContext> dc;
    ComPtr<ID2D1Bitmap1> target;
    UINT w = 0, h = 0;
};

struct MediaNotify;

struct App {
    enum class Mode { Screen, Preview, Config, SelfTest } mode = Mode::Screen;
    HWND parent = nullptr;
    fs::path selfTestOut;
    Content content;
    fs::path appData;

    ComPtr<ID3D11Device> d3d; ComPtr<ID3D11DeviceContext> d3dCtx;
    ComPtr<ID2D1Factory1> d2dFactory; ComPtr<ID2D1Device> d2dDevice; ComPtr<ID2D1DeviceContext> loadDc;
    ComPtr<IWICImagingFactory> wic; ComPtr<IDWriteFactory> dwrite; ComPtr<IDWriteTextFormat> textFmt;
    ComPtr<IMFDXGIDeviceManager> dxgiMgr; UINT resetToken = 0;
    ComPtr<IMFMediaEngine> engine; MediaNotify* notify = nullptr;
    ComPtr<ID3D11Texture2D> videoTex, prevTex;
    std::vector<OutWindow> wins;

    std::vector<size_t> order; size_t pos = 0;
    Visual cur, prev;
    bool curReady = false, videoEnded = false, videoError = false;
    int repeatsLeft = 0;
    double itemStart = 0, fadeStart = -1;
    std::chrono::steady_clock::time_point t0 = std::chrono::steady_clock::now();
    POINT startCursor{}; bool quitting = false;
    double now() const { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); }
} g;

struct MediaNotify : public IMFMediaEngineNotify {
    LONG ref = 1;
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFMediaEngineNotify)) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&ref); }
    STDMETHODIMP_(ULONG) Release() override { LONG r = InterlockedDecrement(&ref); if (!r) delete this; return r; }
    STDMETHODIMP EventNotify(DWORD ev, DWORD_PTR p1, DWORD p2) override {
        if (ev == MF_MEDIA_ENGINE_EVENT_ENDED) g.videoEnded = true;
        if (ev == MF_MEDIA_ENGINE_EVENT_ERROR) { g.videoError = true; logLine("video error: code %u hr %s", (unsigned)p1, hrText((HRESULT)p2).c_str()); }
        return S_OK;
    }
};

static HRESULT initDevices() {
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
    D3D_FEATURE_LEVEL fl[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0 };
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, fl, ARRAYSIZE(fl), D3D11_SDK_VERSION, &g.d3d, nullptr, &g.d3dCtx);
    if (FAILED(hr)) {
        logLine("hardware D3D11 failed %s, using WARP", hrText(hr).c_str());
        hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags & ~D3D11_CREATE_DEVICE_VIDEO_SUPPORT, fl, ARRAYSIZE(fl), D3D11_SDK_VERSION, &g.d3d, nullptr, &g.d3dCtx);
        if (FAILED(hr)) return hr;
    }
    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(g.d3d.As(&mt))) mt->SetMultithreadProtected(TRUE);
    ComPtr<IDXGIDevice> dxgiDev; g.d3d.As(&dxgiDev);
    D2D1_FACTORY_OPTIONS fo = {};
    hr = D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, __uuidof(ID2D1Factory1), &fo, (void**)g.d2dFactory.GetAddressOf());
    if (FAILED(hr)) return hr;
    hr = g.d2dFactory->CreateDevice(dxgiDev.Get(), &g.d2dDevice); if (FAILED(hr)) return hr;
    hr = g.d2dDevice->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &g.loadDc); if (FAILED(hr)) return hr;
    hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g.wic)); if (FAILED(hr)) return hr;
    if (SUCCEEDED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), (IUnknown**)g.dwrite.GetAddressOf()))) {
        g.dwrite->CreateTextFormat(L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, 18.0f, L"en-us", &g.textFmt);
        if (g.textFmt) { g.textFmt->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER); g.textFmt->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER); }
    }
    return S_OK;
}

static HRESULT initEngine() {
    HRESULT hr = MFCreateDXGIDeviceManager(&g.resetToken, &g.dxgiMgr); if (FAILED(hr)) return hr;
    hr = g.dxgiMgr->ResetDevice(g.d3d.Get(), g.resetToken); if (FAILED(hr)) return hr;
    ComPtr<IMFMediaEngineClassFactory> cf;
    hr = CoCreateInstance(CLSID_MFMediaEngineClassFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&cf)); if (FAILED(hr)) return hr;
    ComPtr<IMFAttributes> attr; MFCreateAttributes(&attr, 3);
    g.notify = new MediaNotify();
    attr->SetUnknown(MF_MEDIA_ENGINE_CALLBACK, g.notify);
    attr->SetUnknown(MF_MEDIA_ENGINE_DXGI_MANAGER, g.dxgiMgr.Get());
    attr->SetUINT32(MF_MEDIA_ENGINE_VIDEO_OUTPUT_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM);
    return cf->CreateInstance(0, attr.Get(), &g.engine);
}

static HRESULT createTargets(OutWindow& w) {
    RECT rc; GetClientRect(w.hwnd, &rc);
    w.w = (UINT)std::max<LONG>(1, rc.right - rc.left); w.h = (UINT)std::max<LONG>(1, rc.bottom - rc.top);
    HRESULT hr;
    if (!w.swap) {
        ComPtr<IDXGIDevice> dxgiDev; g.d3d.As(&dxgiDev);
        ComPtr<IDXGIAdapter> adapter; dxgiDev->GetAdapter(&adapter);
        ComPtr<IDXGIFactory2> factory; adapter->GetParent(IID_PPV_ARGS(&factory));
        DXGI_SWAP_CHAIN_DESC1 sd = {};
        sd.Width = w.w; sd.Height = w.h; sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; sd.SampleDesc.Count = 1;
        sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT; sd.BufferCount = 2;
        sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD; sd.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        hr = factory->CreateSwapChainForHwnd(g.d3d.Get(), w.hwnd, &sd, nullptr, nullptr, &w.swap);
        if (FAILED(hr)) { sd.SwapEffect = DXGI_SWAP_EFFECT_DISCARD; sd.BufferCount = 1;
            hr = factory->CreateSwapChainForHwnd(g.d3d.Get(), w.hwnd, &sd, nullptr, nullptr, &w.swap); }
        if (FAILED(hr)) return hr;
        factory->MakeWindowAssociation(w.hwnd, DXGI_MWA_NO_ALT_ENTER);
        hr = g.d2dDevice->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &w.dc); if (FAILED(hr)) return hr;
    } else {
        w.dc->SetTarget(nullptr); w.target.Reset();
        hr = w.swap->ResizeBuffers(0, w.w, w.h, DXGI_FORMAT_UNKNOWN, 0); if (FAILED(hr)) return hr;
    }
    ComPtr<IDXGISurface> surf; w.swap->GetBuffer(0, IID_PPV_ARGS(&surf));
    D2D1_BITMAP_PROPERTIES1 bp = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
        D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE));
    hr = w.dc->CreateBitmapFromDxgiSurface(surf.Get(), &bp, &w.target); if (FAILED(hr)) return hr;
    w.dc->SetTarget(w.target.Get());
    w.dc->SetUnitMode(D2D1_UNIT_MODE_PIXELS);
    return S_OK;
}

static HRESULT decodeImage(const fs::path& p, ComPtr<IWICBitmapSource>& out, UINT& w, UINT& h) {
    ComPtr<IWICBitmapDecoder> dec;
    HRESULT hr = g.wic->CreateDecoderFromFilename(p.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, &dec); if (FAILED(hr)) return hr;
    ComPtr<IWICBitmapFrameDecode> frame; hr = dec->GetFrame(0, &frame); if (FAILED(hr)) return hr;
    ComPtr<IWICBitmapSource> src = frame;
    // Respect the EXIF orientation that phone photos carry.
    ComPtr<IWICMetadataQueryReader> q;
    if (SUCCEEDED(frame->GetMetadataQueryReader(&q))) {
        PROPVARIANT v; PropVariantInit(&v);
        const wchar_t* keys[] = { L"/app1/ifd/{ushort=274}", L"/ifd/{ushort=274}" };
        for (auto k : keys) if (SUCCEEDED(q->GetMetadataByName(k, &v)) && v.vt == VT_UI2) break;
        WICBitmapTransformOptions t = WICBitmapTransformRotate0;
        if (v.vt == VT_UI2) switch (v.uiVal) {
            case 3: t = WICBitmapTransformRotate180; break;
            case 6: t = WICBitmapTransformRotate90; break;
            case 8: t = WICBitmapTransformRotate270; break; }
        PropVariantClear(&v);
        if (t != WICBitmapTransformRotate0) {
            ComPtr<IWICBitmapFlipRotator> r;
            if (SUCCEEDED(g.wic->CreateBitmapFlipRotator(&r)) && SUCCEEDED(r->Initialize(src.Get(), t))) src = r;
        }
    }
    src->GetSize(&w, &h);
    // Keep GPU memory sane: nothing larger than 4096 on the long side.
    const UINT maxSide = 4096;
    if (w > maxSide || h > maxSide) {
        double s = (double)maxSide / std::max(w, h);
        ComPtr<IWICBitmapScaler> sc;
        if (SUCCEEDED(g.wic->CreateBitmapScaler(&sc)) && SUCCEEDED(sc->Initialize(src.Get(), std::max(1u, (UINT)(w * s)), std::max(1u, (UINT)(h * s)), WICBitmapInterpolationModeFant))) {
            src = sc; src->GetSize(&w, &h);
        }
    }
    ComPtr<IWICFormatConverter> conv; hr = g.wic->CreateFormatConverter(&conv); if (FAILED(hr)) return hr;
    hr = conv->Initialize(src.Get(), GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom); if (FAILED(hr)) return hr;
    out = conv; return S_OK;
}

static fs::path mediaPath(const Item& it) { fs::path p = g.content.baseDir / widen(it.file); p.make_preferred(); return p; }

// Start item order[pos]. Returns false if it could not be started (caller skips it).
static bool startItem() {
    const Item& it = g.content.cfg.items[g.order[g.pos]];
    const fs::path p = mediaPath(it);
    std::error_code ec;
    if (!fs::exists(p, ec)) { logLine("missing media %s, skipped", it.file.c_str()); return false; }
    g.curReady = false; g.videoEnded = false; g.videoError = false;
    g.cur = Visual{}; g.cur.item = &it;
    if (!it.video) {
        ComPtr<IWICBitmapSource> src; UINT w = 0, h = 0;
        HRESULT hr = decodeImage(p, src, w, h);
        if (SUCCEEDED(hr)) hr = g.loadDc->CreateBitmapFromWicBitmap(src.Get(), nullptr, &g.cur.bmp);
        if (FAILED(hr)) { logLine("image %s failed %s, skipped", it.file.c_str(), hrText(hr).c_str()); return false; }
        g.cur.w = w; g.cur.h = h; g.curReady = true;
        if (g.engine) g.engine->Pause();
        return true;
    }
    if (!g.engine) { logLine("video %s skipped, no media engine", it.file.c_str()); return false; }
    g.videoTex.Reset();
    const bool single = g.order.size() == 1;
    g.repeatsLeft = it.repeat - 1;
    g.engine->SetLoop(single ? TRUE : FALSE);
    const bool mute = !g.content.cfg.audio || it.muted || g.mode == App::Mode::Preview;
    g.engine->SetMuted(mute ? TRUE : FALSE);
    g.engine->SetVolume(g.content.cfg.volume);
    BSTR url = SysAllocString(p.c_str());
    HRESULT hr = g.engine->SetSource(url); SysFreeString(url);
    if (SUCCEEDED(hr)) hr = g.engine->Play();
    if (FAILED(hr)) { logLine("video %s failed %s, skipped", it.file.c_str(), hrText(hr).c_str()); return false; }
    return true;
}

static void advance() {
    // Keep what is on screen as "prev" for the cross fade.
    g.prev = Visual{};
    if (g.cur.bmp) {
        if (g.cur.item && g.cur.item->video && g.videoTex) {
            // Snapshot the last video frame: the shared texture is overwritten by the next video.
            D3D11_TEXTURE2D_DESC d; g.videoTex->GetDesc(&d);
            g.prevTex.Reset();
            if (SUCCEEDED(g.d3d->CreateTexture2D(&d, nullptr, &g.prevTex))) {
                g.d3dCtx->CopyResource(g.prevTex.Get(), g.videoTex.Get());
                ComPtr<IDXGISurface> s; g.prevTex.As(&s);
                D2D1_BITMAP_PROPERTIES1 bp = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_NONE, D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE));
                g.loadDc->CreateBitmapFromDxgiSurface(s.Get(), &bp, &g.prev.bmp);
            }
        } else g.prev.bmp = g.cur.bmp;
        g.prev.w = g.cur.w; g.prev.h = g.cur.h; g.prev.item = g.cur.item;
    }
    const size_t n = g.order.size();
    for (size_t tries = 0; tries < n; ++tries) {
        if (++g.pos >= n) {
            g.pos = 0;
            if (g.content.cfg.shuffle && n > 2) {
                size_t last = g.order.back();
                std::shuffle(g.order.begin(), g.order.end(), std::mt19937{ std::random_device{}() });
                if (g.order.front() == last) std::swap(g.order.front(), g.order.back());
            }
        }
        if (startItem()) {
            if (g.curReady) { g.itemStart = g.now(); g.fadeStart = g.prev.bmp ? g.now() : -1; } // images; videos start on their first frame
            return;
        }
    }
    g.cur = Visual{}; // nothing playable
}

static void pumpVideo() {
    if (!g.engine || !g.cur.item || !g.cur.item->video) return;
    if (g.videoError) { g.videoError = false; logLine("video %s skipped after error", g.cur.item->file.c_str()); advance(); return; }
    LONGLONG pts;
    if (g.engine->OnVideoStreamTick(&pts) == S_OK) {
        DWORD vw = 0, vh = 0; g.engine->GetNativeVideoSize(&vw, &vh);
        if (vw && vh) {
            D3D11_TEXTURE2D_DESC d = {};
            if (g.videoTex) g.videoTex->GetDesc(&d);
            if (!g.videoTex || d.Width != vw || d.Height != vh) {
                g.videoTex.Reset(); g.cur.bmp.Reset();
                D3D11_TEXTURE2D_DESC nd = {}; nd.Width = vw; nd.Height = vh; nd.MipLevels = 1; nd.ArraySize = 1;
                nd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; nd.SampleDesc.Count = 1; nd.Usage = D3D11_USAGE_DEFAULT;
                nd.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
                if (FAILED(g.d3d->CreateTexture2D(&nd, nullptr, &g.videoTex))) return;
                ComPtr<IDXGISurface> s; g.videoTex.As(&s);
                D2D1_BITMAP_PROPERTIES1 bp = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_NONE, D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE));
                g.loadDc->CreateBitmapFromDxgiSurface(s.Get(), &bp, &g.cur.bmp);
                g.cur.w = vw; g.cur.h = vh;
            }
            MFVideoNormalizedRect srcR = { 0, 0, 1, 1 }; RECT dst = { 0, 0, (LONG)vw, (LONG)vh }; MFARGB border = { 0, 0, 0, 255 };
            if (SUCCEEDED(g.engine->TransferVideoFrame(g.videoTex.Get(), &srcR, &dst, &border)) && !g.curReady) {
                g.curReady = true; g.itemStart = g.now(); g.fadeStart = g.prev.bmp ? g.now() : -1;
            }
        }
    }
    if (g.videoEnded) {
        g.videoEnded = false;
        if (g.repeatsLeft > 0) { --g.repeatsLeft; g.engine->SetCurrentTime(0); g.engine->Play(); }
        else advance();
    }
}

static void drawVisual(ID2D1DeviceContext* dc, const Visual& v, UINT W, UINT H, float opacity, double t) {
    if (!v.bmp || !v.item || opacity <= 0) return;
    double zoom = v.item->zoom;
    if (v.item->kenBurns && !v.item->video) zoom *= 1.0 + 0.08 * std::clamp(t / v.item->durationSec, 0.0, 1.0);
    RectF r = placeItem(W, H, v.w, v.h, v.item->fit, zoom, v.item->offsetX, v.item->offsetY);
    D2D1_RECT_F dst = D2D1::RectF((float)r.x, (float)r.y, (float)(r.x + r.w), (float)(r.y + r.h));
    dc->DrawBitmap(v.bmp.Get(), &dst, opacity, D2D1_INTERPOLATION_MODE_LINEAR, nullptr, nullptr);
}

static void renderAll() {
    const auto& cfg = g.content.cfg;
    const double t = g.now();
    if (g.cur.item && g.curReady && !g.cur.item->video && t - g.itemStart >= g.cur.item->durationSec) {
        advance();
    }
    pumpVideo();
    float a = 1.0f;
    if (g.fadeStart >= 0) {
        const double fd = cfg.fade ? cfg.fadeMs / 1000.0 : 0.0;
        a = fd > 0 ? (float)std::clamp((t - g.fadeStart) / fd, 0.0, 1.0) : 1.0f;
        if (a >= 1.0f) { g.fadeStart = -1; g.prev = Visual{}; g.prevTex.Reset(); }
    }
    const D2D1_COLOR_F bg = D2D1::ColorF(cfg.background);
    for (size_t i = 0; i < g.wins.size(); ++i) {
        auto& w = g.wins[i];
        if (!w.dc) continue;
        w.dc->BeginDraw();
        w.dc->Clear(w.black ? D2D1::ColorF(0, 0, 0) : bg);
        if (!w.black) {
            if (!g.content.found || !g.cur.item) {
                ComPtr<ID2D1SolidColorBrush> br; w.dc->CreateSolidColorBrush(D2D1::ColorF(0.6f, 0.6f, 0.6f), &br);
                if (g.textFmt && br) w.dc->DrawText(L"No content", 10, g.textFmt.Get(), D2D1::RectF(0, 0, (float)w.w, (float)w.h), br.Get());
            } else {
                if (g.prev.bmp) drawVisual(w.dc.Get(), g.prev, w.w, w.h, 1.0f, t - g.itemStart + g.prev.item->durationSec);
                if (g.curReady) drawVisual(w.dc.Get(), g.cur, w.w, w.h, g.prev.bmp ? a : 1.0f, t - g.itemStart);
            }
        }
        HRESULT hr = w.dc->EndDraw();
        if (hr == D2DERR_RECREATE_TARGET) { logLine("render target lost"); g.quitting = true; }
        w.swap->Present(i == 0 ? 1 : 0, 0);
    }
}

// ---------------------------------------------------------------- windows and exit (SPEC 3.3, 3.4)
static void quit() { if (!g.quitting) { g.quitting = true; PostQuitMessage(0); } }

static LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM wp, LPARAM lp) {
    const bool preview = g.mode == App::Mode::Preview;
    switch (m) {
    case WM_SETCURSOR: if (!preview) { SetCursor(nullptr); return TRUE; } break;
    case WM_KEYDOWN: case WM_SYSKEYDOWN: case WM_LBUTTONDOWN: case WM_RBUTTONDOWN: case WM_MBUTTONDOWN: case WM_XBUTTONDOWN:
        if (!preview) { quit(); return 0; } break;
    case WM_ACTIVATEAPP: if (!preview && !wp && g.now() * 1000 > g.content.cfg.graceMs) quit(); break;
    case WM_TIMER:
        if (preview) { if (!IsWindow(g.parent)) quit(); }
        else if (g.now() * 1000 > g.content.cfg.graceMs) {
            POINT p; GetCursorPos(&p);
            if (std::abs(p.x - g.startCursor.x) > g.content.cfg.moveThresholdPx || std::abs(p.y - g.startCursor.y) > g.content.cfg.moveThresholdPx) quit();
        } else GetCursorPos(&g.startCursor); // ignore jitter during the grace period
        return 0;
    case WM_SIZE:
        for (auto& w : g.wins) if (w.hwnd == h && w.swap && LOWORD(lp) && HIWORD(lp)) createTargets(w);
        return 0;
    case WM_CLOSE: quit(); return 0;
    case WM_DESTROY: if (preview) quit(); return 0;
    case WM_ERASEBKGND: return 1;
    }
    return DefWindowProcW(h, m, wp, lp);
}

struct MonInfo { RECT rc; bool primary; };
static BOOL CALLBACK monEnum(HMONITOR hm, HDC, LPRECT, LPARAM lp) {
    MONITORINFOEXW mi = {}; mi.cbSize = sizeof mi; GetMonitorInfoW(hm, &mi);
    auto* v = (std::vector<MonInfo>*)lp; v->push_back({ mi.rcMonitor, (mi.dwFlags & MONITORINFOF_PRIMARY) != 0 });
    UINT dx = 0, dy = 0;
    using GetDpiFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
    static auto fn = (GetDpiFn)GetProcAddress(LoadLibraryW(L"shcore.dll"), "GetDpiForMonitor");
    if (fn) fn(hm, 0, &dx, &dy);
    logLine("monitor %ld,%ld %ldx%ld dpi %u%s", mi.rcMonitor.left, mi.rcMonitor.top, mi.rcMonitor.right - mi.rcMonitor.left, mi.rcMonitor.bottom - mi.rcMonitor.top, dx, (mi.dwFlags & MONITORINFOF_PRIMARY) ? " primary" : "");
    return TRUE;
}

static bool createWindows(HINSTANCE inst) {
    WNDCLASSEXW wc = { sizeof wc }; wc.lpfnWndProc = WndProc; wc.hInstance = inst; wc.lpszClassName = L"VideoScreensaverWnd";
    wc.hCursor = nullptr; wc.hIcon = LoadIconW(inst, MAKEINTRESOURCEW(IDI_APP));
    RegisterClassExW(&wc);
    auto make = [&](RECT r, DWORD style, DWORD ex, HWND parent, bool black, bool primary) {
        HWND h = CreateWindowExW(ex, wc.lpszClassName, L"Video Screensaver", style, r.left, r.top, r.right - r.left, r.bottom - r.top, parent, nullptr, inst, nullptr);
        if (!h) return;
        OutWindow w; w.hwnd = h; w.black = black; w.primary = primary; g.wins.push_back(w);
    };
    if (g.mode == App::Mode::Preview) {
        RECT r; GetClientRect(g.parent, &r);
        make(r, WS_CHILD | WS_VISIBLE, 0, g.parent, false, true);
    } else {
        std::vector<MonInfo> mons; EnumDisplayMonitors(nullptr, nullptr, monEnum, (LPARAM)&mons);
        const DWORD st = WS_POPUP | WS_VISIBLE, ex = WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
        if (g.content.cfg.monitors == Monitors::Span) {
            RECT r = { GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), 0, 0 };
            r.right = r.left + GetSystemMetrics(SM_CXVIRTUALSCREEN); r.bottom = r.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
            make(r, st, ex, nullptr, false, true);
        } else {
            std::stable_sort(mons.begin(), mons.end(), [](auto& a, auto& b) { return a.primary > b.primary; });
            for (auto& m : mons) make(m.rc, st, ex, nullptr, g.content.cfg.monitors == Monitors::PrimaryOnly && !m.primary, m.primary);
        }
    }
    for (auto& w : g.wins) {
        HRESULT hr = createTargets(w);
        if (FAILED(hr)) { logLine("swap chain failed %s", hrText(hr).c_str()); return false; }
        SetTimer(w.hwnd, 1, 50, nullptr);
    }
    if (!g.wins.empty() && g.mode != App::Mode::Preview) SetForegroundWindow(g.wins[0].hwnd);
    return !g.wins.empty();
}

// ---------------------------------------------------------------- /c and /selftest
static void showAbout(HWND owner) {
    std::wstring s = L"Video Screensaver " + widen(VSS_VERSION) + L"\n\n";
    if (g.content.found) s += L"Content: " + widen(g.content.cfg.name) + L" " + widen(g.content.cfg.version) + L" (" + std::to_wstring(g.content.cfg.items.size()) + L" items)\nSource: " + widen(g.content.source) + L"\n";
    else s += L"Content: none found\n" + widen(g.content.error) + L"\n";
    s += L"\nLog: " + g_logPath.wstring() + L"\n\nThis screensaver has no settings of its own. Change its content in Video Screensaver Studio and export it again.";
    MessageBoxW(owner, s.c_str(), L"Video Screensaver", MB_OK | MB_ICONINFORMATION);
}

static std::string jstr(const std::string& s) {
    std::string o = "\"";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
        else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
        else o += (char)c;
    }
    return o + "\"";
}

static int selfTest() {
    bool allOk = g.content.found;
    std::string items;
    if (g.content.found) {
        for (size_t i = 0; i < g.content.cfg.items.size(); ++i) {
            const Item& it = g.content.cfg.items[i];
            const fs::path p = mediaPath(it);
            std::string err; UINT w = 0, h = 0; std::error_code ec;
            if (!fs::exists(p, ec)) err = "missing file";
            else if (!it.video) {
                ComPtr<IWICBitmapSource> src; HRESULT hr = decodeImage(p, src, w, h);
                if (FAILED(hr)) err = "decode failed " + hrText(hr);
            } else {
                ComPtr<IMFSourceReader> rd; HRESULT hr = MFCreateSourceReaderFromURL(p.c_str(), nullptr, &rd);
                ComPtr<IMFMediaType> mt;
                if (SUCCEEDED(hr)) hr = rd->GetNativeMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &mt);
                if (SUCCEEDED(hr)) MFGetAttributeSize(mt.Get(), MF_MT_FRAME_SIZE, &w, &h);
                if (FAILED(hr)) err = "video open failed " + hrText(hr);
            }
            if (!err.empty()) allOk = false;
            char dims[64]; snprintf(dims, sizeof dims, "\"width\":%u,\"height\":%u", w, h);
            if (!items.empty()) items += ",";
            items += "{\"file\":" + jstr(it.file) + ",\"type\":\"" + (it.video ? "video" : "image") + "\",\"ok\":" + (err.empty() ? "true" : "false") + "," + dims + (err.empty() ? "" : ",\"error\":" + jstr(err)) + "}";
        }
        if (g.content.cfg.items.empty()) allOk = false;
    }
    std::string warn;
    for (auto& w : g.content.cfg.warnings) { if (!warn.empty()) warn += ","; warn += jstr(w); }
    std::string out = "{\"ok\":" + std::string(allOk ? "true" : "false") + ",\"version\":" + jstr(VSS_VERSION) +
        ",\"source\":" + jstr(g.content.found ? g.content.source : "") + ",\"error\":" + jstr(g.content.error) +
        ",\"name\":" + jstr(g.content.cfg.name) + ",\"warnings\":[" + warn + "],\"items\":[" + items + "]}\n";
    if (!g.selfTestOut.empty()) { std::ofstream f(g.selfTestOut, std::ios::binary); f << out; }
    logLine("selftest %s", allOk ? "passed" : "failed");
    return allOk ? 0 : 1;
}

// ---------------------------------------------------------------- entry
static void parseArgs() {
    bool explicitMode = false;
    int argc = 0; LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    for (int i = 1; i < argc; ++i) {
        std::wstring a = argv[i];
        if (a.size() < 2 || (a[0] != L'/' && a[0] != L'-')) continue;
        std::wstring k = a.substr(1), v;
        auto colon = k.find(L':'); if (colon != std::wstring::npos) { v = k.substr(colon + 1); k = k.substr(0, colon); }
        for (auto& ch : k) ch = (wchar_t)towlower(ch);
        if (v.empty() && i + 1 < argc && argv[i + 1][0] != L'/' && argv[i + 1][0] != L'-') v = argv[++i];
        // /s never overrides an explicit /p, /c or /selftest (the .scr shell verb appends /S).
        if (k == L"s") { if (!explicitMode) g.mode = App::Mode::Screen; }
        else if (k == L"p" || k == L"l") { g.mode = App::Mode::Preview; g.parent = (HWND)(UINT_PTR)_wcstoui64(v.c_str(), nullptr, 10); }
        else if (k == L"c") { g.mode = App::Mode::Config; g.parent = v.empty() ? GetForegroundWindow() : (HWND)(UINT_PTR)_wcstoui64(v.c_str(), nullptr, 10); }
        else if (k == L"selftest") { g.mode = App::Mode::SelfTest; g.selfTestOut = v; }
        else continue;
        if (k != L"s") explicitMode = true;
    }
    // Windows starts a screensaver with no arguments when you double click it in Explorer: that is
    // the documented "configure" case, but users expect it to run, so treat it as /s.
    LocalFree(argv);
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
    g.appData = knownFolder(FOLDERID_LocalAppData) / L"VideoScreensaver";
    std::error_code ec; fs::create_directories(g.appData, ec);
    g_logPath = g.appData / L"player.log";
    parseArgs();
    const char* modes[] = { "screen", "preview", "config", "selftest" };
    logLine("start version %s mode %s path %s", VSS_VERSION, modes[(int)g.mode], narrow(selfPath().wstring()).c_str());
    if (g.mode == App::Mode::Preview && !IsWindow(g.parent)) { logLine("preview parent invalid"); return 1; }

    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    MFStartup(MF_VERSION, MFSTARTUP_FULL);
    g.content = findContent(g.appData);
    if (g.content.found) logLine("content %s from %s, %zu items", g.content.cfg.name.c_str(), g.content.source.c_str(), g.content.cfg.items.size());
    else logLine("no content: %s", g.content.error.c_str());

    int rc = 0;
    if (g.mode == App::Mode::Config) showAbout(g.parent);
    else {
        HRESULT hr = initDevices();
        if (FAILED(hr)) { logLine("device init failed %s", hrText(hr).c_str()); rc = 2; }
        else if (g.mode == App::Mode::SelfTest) rc = selfTest();
        else {
            bool hasVideo = false;
            for (auto& it : g.content.cfg.items) hasVideo |= it.video;
            if (hasVideo && FAILED(hr = initEngine())) logLine("media engine init failed %s, videos will be skipped", hrText(hr).c_str());
            if (createWindows(inst)) {
                GetCursorPos(&g.startCursor);
                for (size_t i = 0; i < g.content.cfg.items.size(); ++i) g.order.push_back(i);
                if (g.content.cfg.shuffle) std::shuffle(g.order.begin(), g.order.end(), std::mt19937{ std::random_device{}() });
                if (!g.order.empty()) { g.pos = g.order.size() - 1; advance(); g.itemStart = g.now(); g.fadeStart = -1; g.prev = Visual{}; }
                MSG msg;
                while (!g.quitting) {
                    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
                        if (msg.message == WM_QUIT) g.quitting = true;
                        TranslateMessage(&msg); DispatchMessageW(&msg);
                    }
                    if (g.quitting) break;
                    renderAll();
                    if (g.mode == App::Mode::Preview) Sleep(15); // the small preview does not need full speed
                }
            } else rc = 3;
        }
    }
    if (g.engine) { g.engine->Shutdown(); g.engine.Reset(); }
    if (g.notify) { g.notify->Release(); g.notify = nullptr; }
    for (auto& w : g.wins) if (IsWindow(w.hwnd)) DestroyWindow(w.hwnd);
    g.wins.clear();
    // Release every COM object before MFShutdown/CoUninitialize, not in static destructors.
    g.cur = Visual{}; g.prev = Visual{};
    g.videoTex.Reset(); g.prevTex.Reset(); g.dxgiMgr.Reset();
    g.textFmt.Reset(); g.dwrite.Reset(); g.wic.Reset(); g.loadDc.Reset(); g.d2dDevice.Reset(); g.d2dFactory.Reset();
    if (g.d3dCtx) { g.d3dCtx->ClearState(); g.d3dCtx->Flush(); }
    g.d3dCtx.Reset(); g.d3d.Reset();
    MFShutdown(); CoUninitialize();
    logLine("exit %d", rc);
    return rc;
}
