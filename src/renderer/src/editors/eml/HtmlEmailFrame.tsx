import { createEffect, createSignal, onSettled } from "solid-js";

interface HtmlEmailFrameProps {
  srcdoc: string;
  darkMode: boolean;
  registerPrintHandler?: (fn: (() => void) | null) => void;
}

const MIN_FRAME_HEIGHT = 180;

export function HtmlEmailFrame(props: HtmlEmailFrameProps) {
  let iframeEl: HTMLIFrameElement | undefined;
  const [frameHeight, setFrameHeight] = createSignal(MIN_FRAME_HEIGHT);

  let resizeObserver: ResizeObserver | null = null;
  let cleanupListeners: (() => void) | null = null;

  const disconnectFrameObservers = () => {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (cleanupListeners) {
      cleanupListeners();
      cleanupListeners = null;
    }
  };

  const measureHeight = () => {
    const doc = iframeEl?.contentDocument;
    if (!doc) return;
    const html = doc.documentElement;
    const body = doc.body;
    const nextHeight = Math.max(
      MIN_FRAME_HEIGHT,
      body ? body.scrollHeight : 0,
      html ? html.scrollHeight : 0,
    );
    if (Math.abs(nextHeight - frameHeight()) > 1) {
      setFrameHeight(nextHeight);
    }
  };

  const attachToLoadedDocument = () => {
    disconnectFrameObservers();
    const doc = iframeEl?.contentDocument;
    if (!doc || !doc.body) return;

    measureHeight();

    // Observe dynamic layout changes (images loading, window width resize, fonts)
    resizeObserver = new ResizeObserver(() => {
      measureHeight();
    });
    resizeObserver.observe(doc.body);
    if (doc.documentElement) {
      resizeObserver.observe(doc.documentElement);
    }

    const onImageLoad = () => measureHeight();
    const images = Array.from(doc.querySelectorAll("img"));
    for (const img of images) {
      if (!img.complete) {
        img.addEventListener("load", onImageLoad);
        img.addEventListener("error", onImageLoad);
      }
    }

    // Intercept anchor clicks safely: open external links in OS browser,
    // scroll internal #hash links, and block unsafe navigation inside iframe.
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;

      const rawHref = anchor.getAttribute("href")?.trim();
      if (!rawHref) {
        event.preventDefault();
        return;
      }

      if (rawHref.startsWith("#")) {
        event.preventDefault();
        const id = rawHref.slice(1);
        if (!id) return;
        const dest =
          doc.getElementById(id) ??
          doc.querySelector(`[name="${CSS.escape(id)}"]`);
        dest?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }

      const lower = rawHref.toLowerCase();
      if (
        lower.startsWith("http://") ||
        lower.startsWith("https://") ||
        lower.startsWith("mailto:")
      ) {
        event.preventDefault();
        window.open(rawHref, "_blank", "noopener,noreferrer");
        return;
      }

      // Prevent any unexpected navigation inside the sandboxed frame
      event.preventDefault();
    };

    doc.addEventListener("click", onClick);

    const timer1 = window.setTimeout(measureHeight, 120);
    const timer2 = window.setTimeout(measureHeight, 500);

    cleanupListeners = () => {
      doc.removeEventListener("click", onClick);
      for (const img of images) {
        img.removeEventListener("load", onImageLoad);
        img.removeEventListener("error", onImageLoad);
      }
      window.clearTimeout(timer1);
      window.clearTimeout(timer2);
    };
  };

  createEffect(
    () => props.srcdoc,
    () => {
      setFrameHeight(MIN_FRAME_HEIGHT);
    },
  );

  onSettled(() => {
    props.registerPrintHandler?.(() => {
      try {
        iframeEl?.contentWindow?.focus();
        iframeEl?.contentWindow?.print();
      } catch {
        window.print();
      }
    });
    return () => {
      props.registerPrintHandler?.(null);
      disconnectFrameObservers();
    };
  });

  return (
    <div
      class={{
        "eml-html-frame-wrap": true,
        "is-dark-surface": props.darkMode,
      }}
    >
      <iframe
        ref={(el) => {
          iframeEl = el;
        }}
        class="eml-html-iframe"
        title="Email content"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcdoc={props.srcdoc}
        style={{ height: `${frameHeight()}px` }}
        onLoad={attachToLoadedDocument}
      />
    </div>
  );
}
