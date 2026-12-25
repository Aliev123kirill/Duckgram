import createContextMenu from '@helpers/dom/createContextMenu';
import {toastNew} from '@components/toast';
import appDownloadManager from '@lib/appDownloadManager';
import getMediaFromMessage from '@appManagers/utils/messages/getMediaFromMessage';

function dgViewerImageElement(viewer: any): HTMLImageElement | HTMLCanvasElement | null {
  try {
    const root = viewer && viewer.content && (viewer.content.mover || viewer.content.media);
    if(!root) return null;
    const els = Array.from(root.querySelectorAll('img, canvas')) as Array<HTMLImageElement | HTMLCanvasElement>;
    let best: HTMLImageElement | HTMLCanvasElement | null = null;
    let bestArea = 0;
    for(const el of els) {
      const w = (el as HTMLImageElement).naturalWidth || (el as HTMLCanvasElement).width || 0;
      const h = (el as HTMLImageElement).naturalHeight || (el as HTMLCanvasElement).height || 0;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : {width: w, height: h};
      const area = Math.max(w * h, (r.width || 0) * (r.height || 0));
      if(area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  } catch(e) {
    return null;
  }
}

function dgViewerMediaObject(viewer: any): any {
  try {
    const t = viewer && viewer.target;
    if(!t) return null;
    if(t.media && typeof t.media === 'object') return t.media;
    if(t.photo && typeof t.photo === 'object') return t.photo;
    if(t.message) {
      try {
        const m = getMediaFromMessage(t.message, true, t.index);
        if(m) return m;
      } catch(e) {}
    }
  } catch(e) {}
  return null;
}

function dgImageBlobToPng(blob: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if(!blob) {
      reject(new Error('empty blob'));
      return;
    }
    if(blob.type === 'image/png') return resolve(blob);
    const img = new Image();
    const url = URL.createObjectURL(blob);
    const done = () => {
      try {
        URL.revokeObjectURL(url);
      } catch(e) {}
    };
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((b) => {
          done();
          b ? resolve(b) : reject(new Error('toBlob failed'));
        }, 'image/png');
      } catch(e) {
        done();
        reject(e);
      }
    };
    img.onerror = () => {
      done();
      reject(new Error('image decode failed'));
    };
    img.src = url;
  });
}

async function dgCopyViewerImage(viewer: any) {
  try {
    let blob: Blob | null = null;
    const media = dgViewerMediaObject(viewer);
    if(media && appDownloadManager && typeof appDownloadManager.downloadMedia === 'function') {
      try {
        const res: any = await appDownloadManager.downloadMedia({media});
        if(res instanceof Blob) blob = res;
        else if(res && res.blob instanceof Blob) blob = res.blob;
        else if(res && res.data instanceof Blob) blob = res.data;
        else if(res instanceof ArrayBuffer) blob = new Blob([res]);
      } catch(e) {
        console.warn('[Duckgram] copy image: downloadMedia failed', e);
      }
    }
    if(!blob) {
      const el = dgViewerImageElement(viewer);
      if(el) {
        if(el.tagName === 'CANVAS') {
          blob = await new Promise<Blob | null>((r) => (el as HTMLCanvasElement).toBlob((b) => r(b), 'image/png'));
        } else {
          const src = (el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src;
          if(src) {
            const resp = await fetch(src);
            if(resp.ok) blob = await resp.blob();
          }
        }
      }
    }
    if(!blob) throw new Error('image blob not found');
    const png = await dgImageBlobToPng(blob);
    if(!navigator.clipboard || typeof ClipboardItem === 'undefined') throw new Error('clipboard api unavailable');
    await navigator.clipboard.write([new ClipboardItem({'image/png': png})]);
    try {
      toastNew({langPackKey: 'ImageCopied'});
    } catch(e) {}
    return true;
  } catch(e) {
    console.warn('[Duckgram] copy image failed', e);
    try {
      toastNew({langPackKey: 'Error.AnError'});
    } catch(_e) {}
    return false;
  }
}

function dgDownloadViewerImage(viewer: any) {
  try {
    if(typeof viewer.onDownloadClick === 'function') {
      const r = viewer.onDownloadClick();
      if(r && typeof r.catch === 'function') r.catch((e: any) => console.warn('[Duckgram] download image failed', e));
      return;
    }
    const media = dgViewerMediaObject(viewer);
    if(media && appDownloadManager && typeof appDownloadManager.downloadToDisc === 'function') {
      appDownloadManager.downloadToDisc({media});
    }
  } catch(e) {
    console.warn('[Duckgram] download image failed', e);
  }
}

function dgShareViewerImage(viewer: any) {
  try {
    if(typeof viewer.onForwardClick === 'function') viewer.onForwardClick();
  } catch(e) {
    console.warn('[Duckgram] share image failed', e);
  }
}

const __dgImageCtxMenuBound = new WeakSet<object>();

export function dgInitImageContextMenu(viewer: any) {
  try {
    if(!viewer || !viewer.wholeDiv || __dgImageCtxMenuBound.has(viewer)) return;
    __dgImageCtxMenuBound.add(viewer);
    createContextMenu({
      listenTo: viewer.wholeDiv,
      middleware: viewer.middlewareHelper && viewer.middlewareHelper.get ? viewer.middlewareHelper.get() : undefined,
      findElement: (e) => {
        try {
          if(viewer.videoPlayer) return;
          const t = e && (e.target as any);
          if(!t || !t.closest) return;
          if(t.closest('.media-viewer-topbar, .media-viewer-author, .media-viewer-caption, .btn-menu, .popup, .media-viewer-buttons')) return;
          const el = t.closest('img, canvas');
          if(!el) return;
          if(el.closest('video')) return;
          const root = viewer.content && (viewer.content.mover || viewer.content.media);
          if(!root || !root.contains(el)) return;
          const r = el.getBoundingClientRect();
          if(!r || r.width < 8 || r.height < 8) return;
          return el;
        } catch(_e) {
          return;
        }
      },
      buttons: [
        {icon: 'copy', text: 'CopyImage', onClick: () => {dgCopyViewerImage(viewer);}},
        {icon: 'download', text: 'MediaViewer.Context.Download', onClick: () => {dgDownloadViewerImage(viewer);}, verify: () => {
          try {
            const b = viewer.buttons && viewer.buttons.download;
            if(b && b.classList && b.classList.contains('hide')) return false;
            if(typeof viewer.onDownloadClick === 'function') return true;
            return !!dgViewerMediaObject(viewer);
          } catch(e) {
            return false;
          }
        }},
        {icon: 'forward', text: 'Forward', onClick: () => {dgShareViewerImage(viewer);}, verify: () => {
          try {
            if(typeof viewer.onForwardClick !== 'function') return false;
            const b = viewer.buttons && viewer.buttons.forward;
            if(b && b.classList && b.classList.contains('hide')) return false;
            return true;
          } catch(e) {
            return false;
          }
        }}
      ]
    });
  } catch(e) {
    console.warn('[Duckgram] image context menu init failed', e);
  }
}
