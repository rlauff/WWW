#!/usr/bin/env python3
"""Drives web/tests/gpu-vs-cpu.html in chromium and reports whether the WGSL
transformer agrees with the verified CPU one.

Served over http rather than opened as file:// because WebGPU needs a secure
context, and localhost counts as one.

There is no GPU on this laptop, so chromium is asked for SwiftShader -- a software
WebGPU implementation. That is the right trade for this check: it is slow and
exactly as correct as real hardware, and correctness is the only thing being
measured. A tiny 64-wide net keeps it to seconds.
"""
import http.server, socketserver, threading, sys, os, functools, re

WEB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8791

FLAG_SETS = [
    ["--enable-unsafe-webgpu", "--enable-features=Vulkan",
     "--use-angle=swiftshader", "--disable-vulkan-surface"],
    ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"],
    ["--enable-unsafe-webgpu", "--enable-features=Vulkan,VulkanFromANGLE",
     "--use-angle=swiftshader-webgl"],
    ["--enable-unsafe-webgpu"],
]


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=WEB)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def attempt(flags):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(args=flags)
        page = browser.new_page()
        lines = []
        page.on("console", lambda m: lines.append(f"[console] {m.text}"))
        page.goto(f"http://127.0.0.1:{PORT}/tests/gpu-vs-cpu.html")
        try:
            page.wait_for_function(
                "document.getElementById('out').textContent.includes('RESULT')",
                timeout=180000)
        except Exception:
            pass
        text = page.locator("#out").text_content() or ""
        browser.close()
        return text, lines


def main():
    httpd = serve()
    try:
        for i, flags in enumerate(FLAG_SETS):
            print(f"=== attempt {i + 1}: {' '.join(flags)}")
            text, console = attempt(flags)
            print(text)
            if "RESULT PASS" in text:
                print("\nWGSL transformer AGREES with the verified CPU path.")
                return 0
            if "RESULT FAIL" in text:
                print("\nWGSL transformer DISAGREES -- the shaders are wrong, not the flags.")
                for line in console[:10]:
                    print(" ", line)
                return 1
            # RESULT ERROR: usually no adapter, so try the next flag set.
            for line in console[:5]:
                print(" ", line)
            print()
        print("could not obtain a WebGPU adapter under any flag set; NOT verified")
        return 2
    finally:
        httpd.shutdown()


if __name__ == "__main__":
    sys.exit(main())
