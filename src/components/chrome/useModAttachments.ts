import { useEffect, useRef, useState } from "react";
import { subscribeDragDrop } from "@/components/mail/composer-layout";
import { errorMessage } from "@/lib/ipc";
import { invoke } from "./useModChat";

const allowed = ["image/png", "image/jpeg", "image/webp"];
export const imageTypes = allowed.join(",");

async function readImage(file: File) {
  if (!allowed.includes(file.type)) throw Error("Attach PNG, JPEG or WebP images.");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(Error("Couldn’t read this image."));
    reader.readAsDataURL(file);
  });
}

export function useModAttachments(active: boolean, onError: (message: string) => void) {
  const [images, setImages] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const panel = useRef<HTMLElement>(null);
  const attach = async (read: () => Promise<string[]>) => {
    if (loading) return;
    const version = generation.current;
    setLoading(true);
    try {
      const next = [...images, ...(await read())];
      if (version !== generation.current) return;
      if (
        next.length > 4 ||
        next.reduce((sum, image) => sum + image.length, 0) > 32 * 1024 * 1024 + 128
      )
        throw Error("Attach up to four images totaling 24 MB.");
      setImages(next);
      onError("");
    } catch (error) {
      if (version === generation.current) onError(errorMessage(error));
    } finally {
      if (version === generation.current) setLoading(false);
    }
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;
  useEffect(() => {
    if (!active) return;
    const off = subscribeDragDrop((signal) => {
      const over =
        signal.type !== "leave" &&
        panel.current?.contains(document.elementFromPoint(signal.position.x, signal.position.y));
      setDragging(!!over && signal.type !== "drop");
      if (over && signal.type === "drop") {
        void attachRef.current(() => invoke<string[]>("dropped", { paths: signal.paths }));
      }
    });
    return () => {
      off();
      setDragging(false);
    };
  }, [active]);

  function files(list: FileList) {
    const selected = Array.from(list);
    if (!selected.length) return;
    if (
      selected.length + images.length > 4 ||
      selected.reduce((n, f) => n + f.size, 0) > 24 * 1024 * 1024
    )
      return onError("Attach up to four images totaling 24 MB.");
    void attach(() => Promise.all(selected.map(readImage)));
  }
  function clear() {
    generation.current++;
    setLoading(false);
    setImages([]);
  }
  return { images, setImages, panel, dragging, setDragging, files, clear, attach, loading };
}
