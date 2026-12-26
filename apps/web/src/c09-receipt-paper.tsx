import React, { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { createPortal } from 'react-dom';

// Children are the existing authorized receipt, not a client-side re-calculation.
const papers = {
  '80': { title:'80 mm 小票', size:'80mm 297mm' },
  '58': { title:'58 mm 小票', size:'58mm 297mm' },
  'A4': { title:'A4 账单', size:'A4 portrait' },
} as const;
type Paper = keyof typeof papers;

export function ReceiptPaper({children}:{children:ReactNode}) {
  const [paper,setPaper]=useState<Paper>('80');
  const slot=useRef<HTMLDivElement>(null);
  const [host]=useState(()=>{const node=document.createElement('div');node.dataset.receiptHost='';node.style.display='contents';return node;});
  useLayoutEffect(()=>{
    // The open dialog is a Chromium top-layer box. Its overflow/height can truncate
    // long bills even in print media. Move the one existing view, never clone the ledger.
    const media=window.matchMedia('print');
    const prepare=()=>document.body.appendChild(host);
    const restore=()=>slot.current?.appendChild(host);
    const sync=()=>{if(media.matches)prepare();else restore();};
    sync();window.addEventListener('beforeprint',prepare);window.addEventListener('afterprint',restore);
    media.addEventListener('change',sync);
    return ()=>{window.removeEventListener('beforeprint',prepare);window.removeEventListener('afterprint',restore);
      media.removeEventListener('change',sync);host.remove();};
  },[host]);
  return <><div ref={slot} style={{display:'contents'}}/>{createPortal(<section className="c09-op-card c09-op-print" data-paper={paper}>
    <style media="print">{'@page{size:'+papers[paper].size+';margin:0}'}</style>
    <label className="c09-print-control">纸型 <select aria-label="账单纸型" value={paper} onChange={e=>{
      const value=e.currentTarget.value;
      if(value==='80'||value==='58'||value==='A4')setPaper(value);
    }}>{(['80','58','A4'] as const).map(key=><option key={key} value={key}>{papers[key].title}</option>)}</select></label>
    {children}
    <button type="button" onClick={()=>window.print()}>打印本单</button>
  </section>,host)}</>;
}
