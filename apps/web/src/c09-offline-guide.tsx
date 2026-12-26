/// <reference types="vite/client" />
import React from 'react';
import guide from './guides/offline-reconciliation.html?raw';

// Ship an unfilled, self-contained file with the app. Saving it works after connectivity is lost.
const guideUrl='data:text/html;charset=utf-8,'+encodeURIComponent(guide);
export function OfflineGuide() {
  return <a href={guideUrl} download="栖云智宿-断网应急登记与双人核对空表.html">下载断网应急登记空表</a>;
}
