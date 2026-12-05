import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("pieces", {
  chooseVideo: () => ipcRenderer.invoke("pieces:choose"),
  startScan: (input: unknown) => ipcRenderer.invoke("pieces:scan", input),
  status: () => ipcRenderer.invoke("pieces:status"),
  geminiReady: () => ipcRenderer.invoke("pieces:gemini-ready"),
  geminiNote: (id: string) => ipcRenderer.invoke("pieces:gemini-note", { id }),
  compare: (input: unknown) => ipcRenderer.invoke("pieces:compare", input),
  segmentParts: (input: unknown) => ipcRenderer.invoke("pieces:segment", input),
  saveLayout: (input: unknown) =>
    ipcRenderer.invoke("pieces:save-layout", input),
  enhanceScan: (input: unknown) => ipcRenderer.invoke("pieces:enhance", input),
});
