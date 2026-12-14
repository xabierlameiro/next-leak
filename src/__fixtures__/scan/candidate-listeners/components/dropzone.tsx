"use client";

export function Dropzone() {
  const onDrop = () => {
    window.addEventListener("dragend", () => {});
  };
  return <div onDrop={onDrop} />;
}
