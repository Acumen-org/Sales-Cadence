/**
 * The report's styles, written once. The Reports page puts REPORT_DOCUMENT_STYLES in a style tag
 * and the exported file carries the same rules, so the two can never drift apart.
 * tests/report-export-styles.test.ts fails when the document uses a class with no rule here.
 */
export const REPORT_DOCUMENT_STYLES = `
  .rp { display: grid; gap: 20px; color: #1f2a26; font-size: 13px; }
  .rp-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 16px; font-size: 12.5px; color: #55645d; }
  .rp-strong { font-weight: 500; color: #1f2a26; }
  .rp-card { background: #fff; border: 1px solid #e3e8e2; border-radius: 14px; min-width: 0; }
  .rp-tiles { display: grid; gap: 12px; grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .rp-tile { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 0 12px; padding: 18px 20px; }
  .rp-tile-parts { flex-basis: 100%; }
  .rp-label { font-size: 12px; font-weight: 500; color: #6b7a74; }
  .rp-value { margin-top: 8px; font-size: 30px; font-weight: 600; line-height: 1.1; letter-spacing: -0.04em; font-variant-numeric: tabular-nums; }
  .rp-zero { color: #98a59f; }
  .rp-sub { margin-top: 6px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 12px; color: #55645d; }
  .rp-spark { flex-shrink: 0; overflow: visible; }
  .rp-row { display: grid; gap: 16px; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
  .rp-figure { margin: 0; padding: 20px; }
  .rp-caption { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .rp-title { font-size: 14px; font-weight: 600; color: #1f2a26; }
  .rp-aside { font-size: 12px; color: #6b7a74; }
  .rp-legend { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-bottom: 8px; font-size: 12px; color: #3c4a44; }
  .rp-key { display: inline-flex; align-items: center; gap: 7px; min-width: 0; white-space: nowrap; }
  /* B185: in a narrow donut card a long label stops before its figures instead of running over them. */
  .rp-slice .rp-key { overflow: hidden; }
  .rp-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .rp-swatch { display: inline-block; flex-shrink: 0; width: 10px; height: 10px; border-radius: 3px; }
  .rp-svg { display: block; width: 100%; height: auto; overflow: visible; }
  .rp-col:hover rect, .rp-col:hover path { opacity: 0.86; }
  .rp-donut { display: grid; grid-template-columns: 148px minmax(0, 1fr); align-items: center; gap: 20px; }
  .rp-slices { display: grid; gap: 10px; }
  .rp-slice { display: grid; grid-template-columns: minmax(0, 1fr) auto 44px; align-items: center; gap: 10px; font-size: 12.5px; color: #3c4a44; }
  .rp-num { font-variant-numeric: tabular-nums; text-align: right; }
  .rp-muted { color: #6b7a74; }
  .rp-empty { margin: 0; padding: 28px 0; text-align: center; font-size: 12.5px; color: #98a59f; }
  .rp-delta { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums; }
  .rp-up { color: #047857; } .rp-down { color: #b45309; } .rp-flat { color: #98a59f; }
  .rp-was { white-space: nowrap; font-size: 11.5px; color: #6b7a74; }
  .rp-table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: left; }
  .rp-table th { padding: 8px 12px; border-bottom: 1px solid #e3e8e2; background: #f8faf9; font-size: 11.5px; font-weight: 500; color: #55645d; white-space: nowrap; }
  .rp-table td { padding: 10px 12px; border-bottom: 1px solid rgba(227, 232, 226, 0.7); vertical-align: middle; }
  .rp-table tr:last-child td { border-bottom: 0; }
  .rp-table .rp-r { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .rp-name { color: #1f2a26; }
  .rp-bar { display: flex; align-items: center; gap: 8px; min-width: 120px; }
  .rp-track { flex: 1; height: 8px; overflow: hidden; border-radius: 999px; background: #eef1ed; }
  .rp-fill { display: block; height: 100%; border-radius: 999px; }
  .rp-bar-value { min-width: 40px; text-align: right; font-variant-numeric: tabular-nums; }
  .rp-campaigns { display: grid; gap: 12px; }
  .rp-campaign { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 15rem) minmax(0, 11rem); align-items: center; gap: 16px; font-size: 12.5px; }
  .rp-clamp { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: break-word; font-weight: 500; color: #1f2a26; }
  .rp-small { font-size: 12px; color: #6b7a74; }
  .rp-split { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: #55645d; }
  .rp-progress { margin-top: 6px; height: 6px; overflow: hidden; border-radius: 999px; background: #e3e8e2; }
  .rp-progress-fill { height: 100%; border-radius: 999px; }
  .rp-end { text-align: right; color: #3c4a44; font-variant-numeric: tabular-nums; }
  .rp-scroll { overflow-x: auto; }
  .rp a { color: #1d6b55; text-decoration: none; }
  .rp a:hover { text-decoration: underline; }
  /* All outreach's sub-line under a figure: "7 CRM · 3 Cold", or for people "· 1 in both". */
  .rp-parts { margin-top: 4px; font-size: 11.5px; color: #6b7a74; font-variant-numeric: tabular-nums; }
  .rp-facts { display: grid; gap: 12px; grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .rp-fact { padding: 14px 16px; }
  .rp-fact-value { margin-top: 6px; font-size: 22px; font-weight: 600; line-height: 1.1; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
  .rp-warn { border-color: #f1d08a; background: #fffbeb; }
  .rp-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: #e0f2fe; color: #075985; font-size: 11px; font-weight: 500; white-space: nowrap; }
  .rp-flag { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: #fef3c7; color: #92400e; font-size: 11px; white-space: nowrap; }
  .rp-pager { display: flex; justify-content: space-between; gap: 12px; padding-top: 12px; font-size: 12px; color: #55645d; }
  .rp-pager a { margin-left: 12px; }
  .rp-nowrap { white-space: nowrap; }
  @media (max-width: 1535px) {
    /* B185: Calls' By rep table needs the whole width below 1536px, or names wrap. */
    .rp-row.rp-stack { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 1400px) {
    .rp-facts { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (max-width: 900px) {
    .rp-tiles, .rp-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .rp-row, .rp-campaign { grid-template-columns: minmax(0, 1fr); }
  }
`;

/**
 * Reports' tabs (owner, 4 Dec 2026), report-views.tsx. Every figure the same shape, a person their
 * initials in their colour, one bar per row; statuses are words in ink (green for good), red only
 * for what stops work. Rounded corners on cards and controls, no tinted labels.
 */
export const REPORT_VIEW_STYLES = `
  .rx { display: grid; gap: 18px; color: #192b29; font-size: 13.5px; }
  .rx-card { background: #fff; border-radius: 22px; box-shadow: 0 1px 2px rgba(25, 43, 41, 0.04), 0 10px 28px -20px rgba(25, 43, 41, 0.16); min-width: 0; overflow: hidden; }
  .rx-stats { display: grid; gap: 14px; }
  .rx-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  .rx-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .rx-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .rx-tools { display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; }
  .rx-prod { display: grid; gap: 4px; align-content: start; padding: 18px 20px; overflow: visible; }
  .rx-prod-name { display: flex; align-items: center; margin-bottom: 6px; font-size: 15px; font-weight: 600; color: #192b29; }
  .rx-unit { margin-left: 8px; font-size: 13px; font-weight: 500; letter-spacing: 0; color: #65736e; }
  .rx-facts { display: grid; gap: 8px; margin: 12px 0 0; padding: 12px 0 0; border-top: 1px solid #eef1ed; list-style: none; font-size: 13px; color: #40514d; }
  .rx-facts li { display: flex; justify-content: space-between; gap: 12px; }
  .rx-facts b { font-weight: 500; color: #192b29; font-variant-numeric: tabular-nums; }
  .rx-stat { display: grid; gap: 4px; align-content: start; padding: 16px 20px; overflow: visible; }
  .rx-k { font-size: 12.5px; font-weight: 500; color: #65736e; }
  .rx-v { font-size: 30px; font-weight: 600; line-height: 1.1; letter-spacing: -0.04em; font-variant-numeric: tabular-nums; color: #192b29; }
  .rx-s { font-size: 12.5px; color: #65736e; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .rx-good { color: #047857; font-weight: 500; }
  .rx-bad { color: #192b29; font-weight: 500; }
  .rx-mut { color: #65736e; }
  .rx-zero { color: #a4afa8; }
  .rx-red { color: #b91c1c; font-weight: 500; }
  .rx-t1 { color: #7e22ce; font-weight: 500; white-space: nowrap; }
  .rx-t2 { color: #0369a1; font-weight: 500; white-space: nowrap; }
  .rx-t3 { color: #40514d; font-weight: 500; white-space: nowrap; }
  .rx-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; padding: 18px 20px 14px; }
  .rx-title { margin: 0; display: inline-flex; align-items: center; font-size: 15px; font-weight: 600; letter-spacing: -0.015em; color: #192b29; }
  .rx-aside { font-size: 12.5px; color: #65736e; }
  .rx-pad { padding: 0 20px 18px; }
  .rx-pad-x { padding: 0 20px 10px; }
  .rx-two { display: grid; gap: 18px; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); align-items: start; }
  .rx-even-two { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: stretch; }
  .rx-duo { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .rx-duo > div + div { border-left: 1px solid #eef1ed; }
  .rx-scroll { overflow-x: auto; }
  .rx-table { width: 100%; border-collapse: collapse; font-size: 13.5px; text-align: left; }
  .rx-table th { padding: 10px 12px; background: #fafbf9; border-top: 1px solid #e3e8e2; border-bottom: 1px solid #e3e8e2; font-size: 12px; font-weight: 500; color: #65736e; white-space: nowrap; }
  .rx-table td { padding: 11px 12px; border-bottom: 1px solid #eef1ed; vertical-align: middle; color: #40514d; font-variant-numeric: tabular-nums; }
  .rx-table th:first-child, .rx-table td:first-child { padding-left: 20px; }
  .rx-table th:last-child, .rx-table td:last-child { padding-right: 20px; }
  .rx-table tbody tr:last-child td { border-bottom: 0; }
  .rx-table .rx-n { text-align: right; white-space: nowrap; }
  .rx-table .rx-w { width: 190px; }
  .rx-table .rx-wide { width: 34%; }
  .rx-even th { height: 40px; padding-top: 0; padding-bottom: 0; }
  .rx-even td { height: 50px; padding-top: 0; padding-bottom: 0; }
  .rx-name { color: #192b29; font-weight: 500; }
  .rx-on td { background: #f5f6f4; }
  .rx-total td { background: #fafbf9; border-top: 1px solid #e3e8e2; color: #192b29; font-weight: 500; }
  .rx-sub { display: block; font-size: 12px; font-weight: 400; color: #65736e; }
  .rx-num { font-variant-numeric: tabular-nums; }
  .rx-who { display: inline-flex; align-items: center; gap: 10px; min-width: 0; vertical-align: middle; }
  .rx-who-text { min-width: 0; }
  .rx-av { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; border-radius: 999px; font-weight: 600; letter-spacing: 0.02em; }
  .rx-link { color: inherit; text-decoration: underline; text-decoration-color: transparent; text-underline-offset: 3px; }
  .rx-link:hover { color: #24735e; text-decoration-color: currentColor; }
  .rx-red.rx-link { text-decoration-color: rgba(185, 28, 28, 0.35); }
  .rx-red.rx-link:hover { color: #b91c1c; }
  .rx-go { flex-shrink: 0; color: #24735e; font-weight: 500; text-decoration: none; white-space: nowrap; }
  .rx-go:hover { text-decoration: underline; }
  .rx-btn { display: inline-flex; align-items: center; min-height: 32px; padding: 0 11px; border-radius: 10px; background: #eef0ec; color: #2b3c39; font-size: 12.5px; font-weight: 500; text-decoration: none; white-space: nowrap; }
  .rx-btn:hover { background: #e4e8e2; }
  .rx-seg { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: 14px; background: #eceeea; }
  .rx-seg > * { padding: 6px 12px; border-radius: 10px; font-size: 12.5px; font-weight: 500; color: #40514d; text-decoration: none; white-space: nowrap; }
  .rx-seg > *:hover { color: #192b29; }
  .rx-seg .rx-seg-on { background: #fff; color: #192b29; box-shadow: 0 1px 2px rgba(25, 43, 41, 0.12); }
  .rx-seg-n { margin-left: 6px; font-weight: 400; color: #65736e; font-variant-numeric: tabular-nums; }
  .rx-track { display: block; flex: 1; height: 6px; min-width: 48px; max-width: 150px; overflow: hidden; border-radius: 999px; background: #eceeea; }
  .rx-fill { display: block; height: 100%; border-radius: 999px; background: #24735e; }
  .rx-fill-quiet { background: #a4afa8; }
  .rx-share { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
  .rx-share > span:first-child { width: 44px; text-align: right; color: #192b29; font-weight: 500; }
  .rx-was { display: block; margin-top: 2px; font-size: 11.5px; color: #65736e; }
  .rx-mini { display: grid; grid-template-columns: 30px minmax(0, 1fr); align-items: center; gap: 8px; }
  .rx-mini b { text-align: right; font-weight: 500; color: #192b29; }
  .rx-mini .rx-track { max-width: none; }
  .rx-rowbar { display: grid; grid-template-columns: minmax(0, 1fr) 64px; align-items: center; gap: 10px; min-width: 190px; }
  .rx-rowbar-track { display: block; min-width: 0; }
  .rx-rowbar-fill { display: flex; gap: 2px; height: 12px; overflow: hidden; border-radius: 6px; }
  .rx-rowbar-fill > span { display: block; min-width: 2px; }
  .rx-rowbar b { text-align: right; font-weight: 500; color: #192b29; font-variant-numeric: tabular-nums; }
  .rx-legend { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 12.5px; color: #40514d; }
  .rx-legend > span { display: inline-flex; align-items: center; gap: 7px; }
  .rx-legend b { font-weight: 500; color: #192b29; font-variant-numeric: tabular-nums; }
  .rx-swatch { display: inline-block; flex-shrink: 0; width: 10px; height: 10px; border-radius: 3px; }
  .rx-look { list-style: none; margin: 0; padding: 0 20px 8px; }
  .rx-look li { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 14px; padding: 12px 0; border-top: 1px solid #eef1ed; font-size: 13.5px; color: #40514d; }
  .rx-look b { font-weight: 600; color: #192b29; }
  .rx-look .rx-red b { color: inherit; }
  .rx-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px 20px 16px; font-size: 12.5px; color: #65736e; }
  .rx-foot b { font-weight: 500; color: #192b29; }
  .rx-empty { margin: 0; padding: 26px 20px 30px; font-size: 13.5px; color: #65736e; }
  .rx-note { margin: 0; padding: 0 6px; font-size: 12.5px; color: #65736e; }
  .rx-note b { font-weight: 500; color: #192b29; }
  .rx-alert { margin: 0; padding: 14px 20px; font-size: 13.5px; }
  .rx-following { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0 6px; font-size: 13px; }
  .rx-live-word { font-weight: 500; color: #192b29; text-decoration: underline; text-decoration-color: #24735e; text-decoration-thickness: 1.5px; text-underline-offset: 4px; }
  .rx-sep { margin-right: 6px; color: #a4afa8; }
  .rx-live { text-decoration: underline; text-decoration-color: #24735e; text-decoration-thickness: 2px; text-underline-offset: 5px; }
  .rx-matrix .rx-cell { display: inline-block; padding: 2px 8px; border-radius: 8px; font-weight: 600; color: #192b29; text-decoration: none; }
  .rx-matrix .rx-cell.rx-good { color: #047857; }
  .rx-matrix a.rx-cell:hover { background: #eef0ec; }
  .rx-matrix .rx-picked { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
  .rx-stack { display: flex; gap: 2px; height: 14px; overflow: hidden; border-radius: 7px; margin-bottom: 16px; }
  .rx-stack > span { display: block; min-width: 2px; }
  .rx-keys { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; font-size: 13.5px; color: #40514d; }
  .rx-keys li { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto 46px; align-items: center; gap: 10px; }
  .rx-keys b { font-weight: 500; color: #192b29; font-variant-numeric: tabular-nums; }
  .rx-keys li > span:last-child { text-align: right; font-variant-numeric: tabular-nums; }
  .rx-hours { display: flex; gap: 8px; height: 214px; padding: 0 20px 18px; }
  .rx-hour { display: flex; flex: 1; flex-direction: column; align-items: center; gap: 6px; font-size: 11.5px; color: #65736e; }
  .rx-hour b { font-weight: 500; color: #192b29; font-variant-numeric: tabular-nums; }
  .rx-hour-col { display: flex; flex: 1; align-items: flex-end; justify-content: center; width: 100%; }
  .rx-hour-col > span { display: block; width: 100%; max-width: 34px; border-radius: 6px 6px 0 0; }
  .rx-funnel { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px; min-width: 640px; padding: 4px 20px 18px; }
  .rx-step { display: grid; justify-items: start; align-content: start; gap: 2px; }
  .rx-step-col { display: flex; align-items: flex-end; width: 100%; height: 120px; margin-bottom: 8px; }
  .rx-step-col > span { display: block; width: 100%; border-radius: 8px 8px 3px 3px; background: #24735e; }
  .rx-step b { font-size: 22px; font-weight: 600; letter-spacing: -0.035em; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .rx-step-name { font-size: 13px; font-weight: 500; color: #192b29; }
  .rx-i { position: relative; display: inline-flex; width: 17px; height: 17px; margin-left: 7px; align-items: center; justify-content: center; border: 1px solid #a4afa8; border-radius: 999px; font-size: 10.5px; font-weight: 600; font-style: normal; color: #65736e; cursor: help; vertical-align: 1px; }
  .rx-i:hover, .rx-i:focus { border-color: #24735e; color: #24735e; outline: none; }
  .rx-tip { position: absolute; z-index: 40; top: 24px; left: -12px; display: none; width: 300px; max-width: 76vw; padding: 12px 14px; border: 1px solid #e3e8e2; border-radius: 14px; background: #fff; box-shadow: 0 20px 60px -12px rgba(25, 43, 41, 0.22); font-size: 12.5px; font-weight: 400; line-height: 1.5; color: #40514d; text-align: left; white-space: normal; letter-spacing: 0; }
  .rx-i:hover .rx-tip, .rx-i:focus .rx-tip { display: block; }
  .rx-aside .rx-i .rx-tip, .rx-tip-left .rx-tip { left: auto; right: -12px; }
  .rx-section { display: grid; gap: 14px; margin-bottom: 36px; }
  .rx-section > h2 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
  .rx-scope { margin: -8px 0 20px; color: #65736e; }
  @media (max-width: 1280px) {
    .rx-5 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (max-width: 1100px) {
    .rx-two, .rx-even-two, .rx-duo { grid-template-columns: minmax(0, 1fr); }
    .rx-duo > div + div { border-left: 0; border-top: 1px solid #eef1ed; }
  }
  @media (max-width: 700px) {
    .rx-5, .rx-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .rx-3 { grid-template-columns: minmax(0, 1fr); }
  }
`;

export const REPORT_EXPORT_STYLES = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px; background: #f5f6f4; color: #1f2a26; font: 14px/1.5 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  h1 { font-size: 22px; letter-spacing: -0.02em; margin: 0 0 16px; }
  figure { margin: 0; }
  ${REPORT_DOCUMENT_STYLES}
  ${REPORT_VIEW_STYLES}
  @media print { body { padding: 0; background: #fff; } .rp-card { break-inside: avoid; } }
`;
