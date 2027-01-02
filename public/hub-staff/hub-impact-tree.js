/* Hub Impact Tree (versi 3: tab Growth / My Forest / Badges + sasaran bulanan) untuk Hub Staff Dashboard.
   Pasang dengan satu baris dalam hub-staff-dashboard.html (sebelum </body>):
   <script src="/hub-staff/hub-impact-tree.js"></script>
   Panel dimasukkan automatik selepas bahagian "Needs attention" (atau sebelum "Quick Actions" pada dashboard lama). Data dari GET /api/hub-transfers/impact. */
(function () {
    'use strict';
    if (document.getElementById('hubImpactTree')) return;

    var API = '/api/hub-transfers/impact';
    var FOREST_VISIBLE = 8;                     // kad kelihatan mula-mula (termasuk pokok yang sedang membesar)
    var KEY_TREES = 'w2wHubTreesSeen';
    var KEY_BADGES = 'w2wHubBadgesSeen';
    var STAGES = [
        { at: 0,    name: 'Seed' },
        { at: 0.10, name: 'Seedling' },
        { at: 0.25, name: 'Young Plant' },
        { at: 0.45, name: 'Sapling' },
        { at: 0.70, name: 'Growing Tree' }
    ];

    // ---------- CSS ----------
    var css = '\
.hit-panel{background:#fff;border:1px solid #dfe7df;border-radius:14px;padding:25px;margin:20px 0 22px}\
.hit-panel h2{margin:0 0 6px;font-family:Georgia,serif;color:#155c48}\
.hit-sub{color:#84938a;font-size:14px;margin:0}\
.hit-layout{display:grid;grid-template-columns:1.3fr 1fr;gap:20px}\
.hit-garden{background:linear-gradient(#eef6ef,#e0eee2);border-radius:12px;padding:15px 22px 20px;text-align:center}\
.hit-scene{width:100%;max-width:320px;height:210px;margin:auto;position:relative;overflow:hidden}\
.hit-sun{position:absolute;top:23px;right:30px;width:42px;height:42px;border-radius:50%;background:#f9e4a6;box-shadow:0 0 25px #fff0b8}\
.hit-soil{position:absolute;left:50%;bottom:8px;transform:translateX(-50%);width:78%;height:29px;background:#9c7858;border-radius:50%;box-shadow:inset 0 -7px #876346,0 7px 12px #244c3020}\
.hit-seed{position:absolute;width:19px;height:13px;background:#76513a;border-radius:65% 30% 60% 35%;left:calc(50% - 9px);bottom:27px;transform:rotate(-25deg);display:none}\
.hit-plant{--scale:1;position:absolute;width:200px;height:180px;bottom:25px;left:50%;transform:translateX(-50%) scale(var(--scale));transform-origin:bottom center;transition:transform .8s ease;opacity:0}\
.hit-trunk{position:absolute;width:16px;height:108px;bottom:0;left:92px;background:linear-gradient(90deg,#795238,#bc9467);border-radius:70% 65% 20% 20%}\
.hit-branch{position:absolute;left:94px;bottom:46px;width:10px;height:65px;background:#896143;transform-origin:bottom center;border-radius:8px}\
.hit-branch.left{transform:rotate(-45deg)}.hit-branch.right{transform:rotate(43deg);bottom:57px}\
.hit-leaf{position:absolute;border-radius:50% 12% 50% 12%;background:linear-gradient(135deg,#9dc968,#4c9863);width:62px;height:34px;bottom:75px}\
.hit-leaf.left{left:43px;transform:rotate(18deg)}.hit-leaf.right{right:40px;transform:rotate(-18deg) scaleX(-1)}\
.hit-crown{position:absolute;width:94px;height:90px;border-radius:48% 52% 45% 55%;background:radial-gradient(circle at 30% 24%,#8ecb73,#377e47 76%);box-shadow:inset -5px -6px 12px #20552e28}\
.hit-crown.one{left:10px;top:52px}.hit-crown.two{right:10px;top:50px}.hit-crown.three{left:53px;top:10px}.hit-crown.four{left:48px;top:65px}\
.hit-crown.five{left:18px;top:21px;width:74px;height:72px}.hit-crown.six{right:18px;top:17px;width:76px;height:75px}\
.hit-scene[data-stage="0"] .hit-seed{display:block}\
.hit-scene[data-stage="1"] .hit-plant{--scale:.34;opacity:1}\
.hit-scene[data-stage="2"] .hit-plant{--scale:.55;opacity:1}\
.hit-scene[data-stage="3"] .hit-plant{--scale:.72;opacity:1}\
.hit-scene[data-stage="4"] .hit-plant{--scale:.88;opacity:1}\
.hit-scene[data-stage="5"] .hit-plant{--scale:1;opacity:1}\
.hit-scene:is([data-stage="1"],[data-stage="2"]) .hit-trunk{background:linear-gradient(90deg,#39764b,#75b86e);width:10px;left:95px}\
.hit-scene:is([data-stage="1"],[data-stage="2"]) .hit-branch,\
.hit-scene:is([data-stage="1"],[data-stage="2"]) .hit-crown,\
.hit-scene:is([data-stage="3"],[data-stage="4"],[data-stage="5"]) .hit-leaf,\
.hit-scene[data-stage="3"] .hit-crown:is(.four,.five,.six),\
.hit-scene[data-stage="4"] .hit-crown:is(.five,.six){display:none}\
.hit-stage{color:#155c48;font:bold 23px Georgia,serif;margin:6px 0}\
.hit-plabel{font-size:12px;display:flex;justify-content:space-between;gap:8px}\
.hit-bar{height:9px;border-radius:10px;background:#cbded0;overflow:hidden;margin:10px 0}\
.hit-fill{height:100%;width:0;background:#155c48;border-radius:10px;transition:width .7s ease}\
.hit-msg{font-size:13px;color:#496957;margin:7px 0 0}\
.hit-tipwrap{position:relative;display:inline-flex;align-items:center;gap:6px;text-align:left}\
.hit-info{width:16px;height:16px;border-radius:50%;background:#dcebe1;color:#155c48;font:bold 11px/16px Arial,sans-serif;text-align:center;cursor:help;flex-shrink:0;outline:none;font-style:normal}\
.hit-info:hover,.hit-info:focus{background:#155c48;color:#fff}\
.hit-tip{display:none;pointer-events:none;position:absolute;left:0;top:calc(100% + 8px);z-index:20;width:250px;max-width:74vw;background:#1f3a2f;color:#fff;font:12px/1.5 Arial,sans-serif;font-weight:normal;padding:10px 12px;border-radius:8px;box-shadow:0 6px 18px #0003;white-space:normal}\
.hit-tip::before{content:" ";position:absolute;left:14px;top:-5px;width:10px;height:10px;background:#1f3a2f;transform:rotate(45deg)}\
.hit-tip b{color:#bfe8cf}\
.hit-tipwrap:hover .hit-tip,.hit-tipwrap:focus-within .hit-tip{display:block}\
.hit-rules{font-size:11px;color:#6b8175;margin:10px 0 0}\
.hit-mg{margin-top:12px;text-align:left;background:#ffffffa8;border-radius:10px;padding:10px 12px}\
.hit-mg .t{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#496957;margin-bottom:6px}\
.hit-mg .hit-bar{height:10px;margin:0 0 6px}.hit-mg .hit-fill{background:#2b8a66}.hit-mg .s{font-size:11px;color:#6b8175}\
.hit-metrics{display:grid;gap:15px;grid-auto-rows:minmax(0,auto);align-content:start}\
.hit-metric{border:1px solid #dfe7df;border-radius:12px;padding:20px 23px;background:#f6faf6}\
.hit-metric.trees{background:#fff7e9;border-color:#f2e3ca}\
.hit-label{font-size:14px;font-weight:bold;color:#526c5c}\
.hit-value{font-size:34px;font-weight:bold;color:#155c48;margin:8px 0}\
.hit-metric.trees .hit-value{color:#a65b1e}\
.hit-note{font-size:13px;color:#63766a;margin:0;line-height:1.5}\
.hit-list{margin:8px 0 0;padding:0;list-style:none;font-size:13px;color:#3d5a4a}\
.hit-list li{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:1px solid #e6eee7}\
.hit-list li:last-child{border-bottom:0}\
.hit-banner{display:none;background:#fff3d6;border:1px solid #f0d99b;color:#7a5410;border-radius:10px;padding:12px 16px;margin-top:16px;font-size:14px;align-items:center;justify-content:space-between;gap:12px}\
.hit-banner.show{display:flex}\
.hit-banner button{border:0;background:#155c48;color:#fff;border-radius:8px;padding:8px 14px;font-weight:bold;cursor:pointer;font-size:12px}\
.hit-error{color:#b42318;font-size:13px;margin-top:14px}\
.hit-tabs{display:flex;gap:8px;margin:16px 0 0;padding:5px;background:#eef3ee;border:1px solid #dfe7df;border-radius:12px}\
.hit-tab{flex:1;border:0;background:transparent;border-radius:9px;padding:11px 14px;font:600 14px Arial,sans-serif;color:#6b8175;cursor:pointer;position:relative}\
.hit-tab.active{background:#fff;color:#155c48;box-shadow:0 1px 4px #0001}\
.hit-cnt{display:inline-block;background:#dfeee4;color:#155c48;border-radius:10px;padding:1px 8px;font-size:12px;margin-left:6px}\
.hit-dot{position:absolute;top:8px;right:12px;width:9px;height:9px;border-radius:50%;background:#e5484d;display:none}\
.hit-pane{display:none;margin-top:16px}.hit-pane.show{display:block}\
.hit-forest{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}\
.hit-ftree{background:linear-gradient(#eef6ef,#e0eee2);border-radius:12px;padding:10px 8px 14px;text-align:center;display:flex;flex-direction:column;gap:3px}\
.hit-ftree b{font:bold 15px Georgia,serif;color:#155c48}.hit-ftree span{font-size:12px;color:#496957}\
.hit-ftree.grow{outline:2px dashed #9bc3a6;background:#f4f9f4}\
.hit-mini{height:110px;overflow:hidden}.hit-mini .hit-scene{zoom:.5;margin:0 auto;height:210px}\
.hit-more{display:block;margin:14px auto 0;border:1px solid #cfe0d3;background:#fff;color:#155c48;border-radius:8px;padding:9px 16px;font-weight:bold;font-size:12px;cursor:pointer}\
.hit-empty{color:#6b8175;font-size:13px;text-align:center;padding:24px 0}\
.hit-badges{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}\
.hit-badge{border:1px solid #dfe7df;border-radius:12px;padding:14px 8px;text-align:center;display:flex;flex-direction:column;gap:5px;font-size:12px;color:#63766a}\
.hit-badge b{color:#243d34;font-size:13px}.hit-badge .ic{font-size:30px}.hit-badge.off{opacity:.6;filter:grayscale(.7)}\
.hit-badge.on{background:#fff7e9;border-color:#f2e3ca}.hit-badge em{font-style:normal;font-weight:bold;color:#a65b1e;font-size:11px}.hit-badge em.lock{color:#6b8175}\
@media(max-width:1000px){.hit-forest{grid-template-columns:repeat(2,1fr)}}\
@media(max-width:850px){.hit-layout{grid-template-columns:1fr}.hit-tab{padding:10px 6px;font-size:12px}}\
@media(prefers-reduced-motion:reduce){.hit-plant,.hit-fill{transition:none}}';
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    // ---------- HTML ----------
    function sceneHTML(stage, id) {
        return '<div class="hit-scene" ' + (id ? 'id="' + id + '" ' : '') + 'data-stage="' + stage + '" aria-hidden="true">' +
            '<div class="hit-sun"></div><div class="hit-soil"></div><div class="hit-seed"></div>' +
            '<div class="hit-plant"><div class="hit-trunk"></div><div class="hit-branch left"></div><div class="hit-branch right"></div>' +
            '<div class="hit-leaf left"></div><div class="hit-leaf right"></div>' +
            '<div class="hit-crown one"></div><div class="hit-crown two"></div><div class="hit-crown three"></div>' +
            '<div class="hit-crown four"></div><div class="hit-crown five"></div><div class="hit-crown six"></div></div></div>';
    }

    var panel = document.createElement('section');
    panel.className = 'hit-panel';
    panel.id = 'hubImpactTree';
    panel.innerHTML =
'<h2>Hub Impact Tree</h2>' +
'<p class="hit-sub">Every item that passes Quality Check helps your hub grow a greener future.</p>' +
'<div class="hit-banner" id="hitBanner" role="status"><span id="hitBannerText"></span><button type="button" id="hitBannerBtn">Plant a new seed</button></div>' +
'<div class="hit-tabs" role="tablist">' +
  '<button type="button" class="hit-tab active" data-t="g" role="tab">\uD83C\uDF31 Growth</button>' +
  '<button type="button" class="hit-tab" data-t="f" role="tab">\uD83C\uDF33 My Forest <span class="hit-cnt" id="hitForestCnt">-</span></button>' +
  '<button type="button" class="hit-tab" data-t="b" role="tab">\uD83C\uDFC5 Badges <span class="hit-cnt" id="hitBadgeCnt">-</span><span class="hit-dot" id="hitDot"></span></button>' +
'</div>' +
'<div class="hit-pane show" id="hitPaneG"><div class="hit-layout">' +
  '<div class="hit-garden">' + sceneHTML('loading', 'hitScene') +
    '<div class="hit-stage" id="hitStage">Loading...</div>' +
    '<div class="hit-plabel"><span class="hit-tipwrap"><span>Growth progress</span>' +
      '<i class="hit-info" tabindex="0" role="button" aria-label="About growth progress">i</i><span class="hit-tip" id="hitGrowTip" role="tooltip"></span></span>' +
      '<strong id="hitProgText">-</strong></div>' +
    '<div class="hit-bar" role="progressbar" aria-label="Tree growth progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="hitBar"><div class="hit-fill" id="hitFill"></div></div>' +
    '<p class="hit-msg" id="hitMsg" aria-live="polite">Retrieving Quality Check results...</p>' +
    '<div class="hit-mg" id="hitMonthly" style="display:none"><div class="t"><span class="hit-tipwrap"><span id="hitMonthText"></span>' +
        '<i class="hit-info" tabindex="0" role="button" aria-label="About the monthly goal">i</i><span class="hit-tip" id="hitMonthTip" role="tooltip"></span></span>' +
        '<strong id="hitMonthPct"></strong></div>' +
      '<div class="hit-bar"><div class="hit-fill" id="hitMonthFill"></div></div><div class="s" id="hitMonthSub"></div></div>' +
    '<p class="hit-rules" id="hitRules"></p>' +
  '</div>' +
  '<div class="hit-metrics">' +
    '<div class="hit-metric trees"><div class="hit-label"><span class="hit-tipwrap"><span>\uD83C\uDF33 Trees Completed</span><i class="hit-info" tabindex="0" role="button" aria-label="About trees completed">i</i><span class="hit-tip" id="hitTreesTip" role="tooltip"></span></span></div><div class="hit-value" id="hitTrees">-</div><p class="hit-note" id="hitTreesNote"></p></div>' +
    '<div class="hit-metric"><div class="hit-label"><span class="hit-tipwrap"><span>Total Points Earned</span><i class="hit-info" tabindex="0" role="button" aria-label="About total points">i</i><span class="hit-tip" id="hitPointsTip" role="tooltip"></span></span></div><div class="hit-value" id="hitPoints">-</div><p class="hit-note" id="hitBreak">Only items that pass QC earn points.</p></div>' +
    '<div class="hit-metric" id="hitRecentBox" style="display:none"><div class="hit-label"><span class="hit-tipwrap"><span>Latest QC Contributions</span><i class="hit-info" tabindex="0" role="button" aria-label="About latest QC contributions">i</i><span class="hit-tip" id="hitRecentTip" role="tooltip"></span></span></div><ul class="hit-list" id="hitRecent"></ul></div>' +
  '</div></div></div>' +
'<div class="hit-pane" id="hitPaneF"><div class="hit-forest" id="hitForest"></div><button type="button" class="hit-more" id="hitMore" style="display:none"></button></div>' +
'<div class="hit-pane" id="hitPaneB"><div class="hit-badges" id="hitBadges"></div></div>' +
'<div class="hit-error" id="hitError" style="display:none"></div>';

    // Letak selepas bahagian "Needs attention", atau sebelum "Quick Actions" (dashboard lama); jika tiada, di hujung <main>
    var anchor = null;
    var after = document.getElementById('needsAttention');
    var heads = document.querySelectorAll('h2');
    for (var i = 0; i < heads.length && !after; i++) {
        if (/quick actions/i.test(heads[i].textContent)) { anchor = heads[i].closest('section') || heads[i].parentElement; break; }
    }
    if (after && after.parentNode) after.parentNode.insertBefore(panel, after.nextSibling);
    else if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(panel, anchor);
    else (document.querySelector('main') || document.body).appendChild(panel);

    // ---------- Helpers ----------
    function $(id) { return document.getElementById(id); }
    function fmt(n) { return (Math.round((Number(n) || 0) * 10) / 10).toLocaleString('en-MY'); }
    function fmt2(n) { return (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-MY'); }
    function stageFor(ratio) { var s = 0; for (var k = 0; k < STAGES.length; k++) if (ratio >= STAGES[k].at) s = k; return s; }
    function staffSuffix() {
        try { var u = JSON.parse(sessionStorage.getItem('w2wUser') || 'null'); var id = u && (u.staffID || u.StaffID); return id ? '_' + id : ''; }
        catch (e) { return ''; }
    }
    function getNum(base) { try { var v = localStorage.getItem(base + staffSuffix()); return v === null ? null : Number(v); } catch (e) { return null; } }
    function setNum(base, n) { try { localStorage.setItem(base + staffSuffix(), String(n)); } catch (e) {} }
    function fmtDate(v) {
        if (!v) return '-';
        var d = new Date(v);
        if (isNaN(d.getTime())) return '-';
        return d.toLocaleDateString('en-MY', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kuala_Lumpur' });
    }
    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    // ---------- Tab ----------
    var tabs = panel.querySelectorAll('.hit-tab');
    var data = null, showAll = false;
    function openTab(t) {
        for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('active', tabs[i].getAttribute('data-t') === t);
        $('hitPaneG').classList.toggle('show', t === 'g');
        $('hitPaneF').classList.toggle('show', t === 'f');
        $('hitPaneB').classList.toggle('show', t === 'b');
        if (t === 'b' && data) { setNum(KEY_BADGES, earnedCount(data)); $('hitDot').style.display = 'none'; }
    }
    for (var ti = 0; ti < tabs.length; ti++) {
        tabs[ti].addEventListener('click', (function (b) { return function () { openTab(b.getAttribute('data-t')); }; })(tabs[ti]));
    }
    function earnedCount(d) { return (d.badges || []).filter(function (b) { return b.earned; }).length; }

    // ---------- Growth ----------
    function setTree(stage, text, pct, progText, msg) {
        $('hitScene').dataset.stage = String(stage);
        $('hitStage').textContent = text;
        $('hitFill').style.width = pct + '%';
        $('hitBar').setAttribute('aria-valuenow', String(Math.round(pct)));
        $('hitProgText').textContent = progText;
        $('hitMsg').textContent = msg;
    }

    function growthState(d) {
        var target = Number(d.treeTarget) || 200, inTree = Number(d.pointsInTree) || 0, trees = Number(d.treesCompleted) || 0;
        var ratio = Math.min(inTree / target, 1), stage = stageFor(ratio), next = STAGES[stage + 1], msg;
        if (inTree === 0 && trees === 0) msg = 'Send items to Quality Check. Every item that passes adds points.';
        else if (next) msg = fmt(Math.ceil(next.at * target) - inTree) + ' more point(s) until ' + next.name + '.';
        else msg = fmt(target - inTree) + ' more point(s) to complete this tree!';
        return { target: target, inTree: inTree, trees: trees, stage: stage, pct: Math.round(ratio * 100), msg: msg };
    }

    function renderGrowth(d, celebrate) {
        var g = growthState(d);
        if (celebrate) setTree(5, 'Full-Grown Tree', 100, g.target + ' / ' + g.target, 'Congratulations! Tree #' + g.trees + ' is fully grown.');
        else setTree(g.stage, STAGES[g.stage].name, g.pct, fmt(g.inTree) + ' / ' + g.target, g.msg);

        var ppk = Number((d.rates || {}).pointsPerKg) || 10;
        $('hitRules').textContent = '1 kg passed = ' + ppk + ' pts (food weight is set in the Food Directory) \u00B7 ' + g.target + ' pts = 1 tree';
        $('hitGrowTip').innerHTML = '<b>Growth progress</b> is your <b>total points</b> since the start. 1 kg passed QC = ' + ppk + ' pts. It never goes down or resets. Every ' + g.target + ' pts grows one full tree.';
        $('hitTreesTip').innerHTML = '<b>Trees completed</b> counts full trees. A tree is completed every ' + g.target + ' points (' + fmt2(g.target / ppk) + ' kg passed QC). Extra points carry over to the next tree. Finished trees stay in <b>My Forest</b> and are never removed.';
        $('hitPointsTip').innerHTML = '<b>Total points</b> = kg passed QC \u00D7 ' + ppk + '. Food in pcs is converted to kg using the weight per piece set in the Food Directory (estimated if not set). Rejected items earn no points, and items not yet checked by QC earn nothing.';
        $('hitRecentTip').innerHTML = '<b>Latest QC contributions</b> lists the 5 most recent items that passed QC and the points each one added to your total.';
        $('hitTrees').textContent = g.trees;
        $('hitTreesNote').textContent = g.trees === 0 ? 'Complete your first tree at ' + g.target + ' points.' : 'Tree #' + (g.trees + 1) + ' is growing now.';
        $('hitPoints').textContent = fmt(d.totalPoints);
        $('hitBreak').textContent = 'Passed: ' + fmt(d.passedFoodPcs) + ' pcs food (' + fmt2(d.passedFoodKg) + ' kg) \u00B7 ' + fmt2(d.passedCoffeeKg) + ' kg coffee' +
            (d.rejectedUnits > 0 ? ' \u00B7 ' + fmt(d.rejectedUnits) + ' rejected (no points)' : '') +
            (d.estimatedBatches > 0 ? ' \u00B7 ' + d.estimatedBatches + ' batch(es) use an estimated weight' : '');

        var m = d.monthly;
        if (m) {
            $('hitMonthly').style.display = '';
            $('hitMonthText').textContent = 'Monthly goal: ' + fmt2(m.kg) + ' / ' + fmt2(m.targetKg) + ' kg passed QC';
            $('hitMonthTip').innerHTML = '<b>Monthly goal</b> counts only the kg that passed QC <b>this month</b>. Target: ' + fmt2(m.targetKg) + ' kg. It resets to 0 on the 1st. Reaching it in consecutive months unlocks streak badges. It does not affect tree growth.';
            $('hitMonthPct').textContent = m.percent + '%';
            $('hitMonthFill').style.width = m.percent + '%';
            $('hitMonthSub').textContent = m.reached ? 'Goal reached this month. Well done!' :
                fmt2(Math.max(0, m.targetKg - m.kg)) + ' kg to go \u00B7 ' + m.daysLeft + ' day(s) left this month';
        }

        var list = $('hitRecent');
        list.replaceChildren();
        (d.recent || []).slice(0, 3).forEach(function (x) {
            var li = el('li');
            li.appendChild(el('span', '', x.itemname + ' (' + fmt(x.passed) + ' ' + x.unit + (x.unit === 'kg' ? '' : ', ' + fmt2(x.kg) + ' kg') + ')'));
            li.appendChild(el('strong', '', '+' + fmt2(x.points) + ' pts'));
            list.appendChild(li);
        });
        $('hitRecentBox').style.display = (d.recent && d.recent.length) ? '' : 'none';
    }

    // ---------- Forest ----------
    function forestCard(num, line1, line2, stage, growing) {
        var c = el('div', 'hit-ftree' + (growing ? ' grow' : ''));
        var mini = el('div', 'hit-mini');
        mini.innerHTML = sceneHTML(stage);
        c.appendChild(mini);
        c.appendChild(el('b', '', 'Tree #' + num));
        c.appendChild(el('span', '', line1));
        c.appendChild(el('span', '', line2));
        return c;
    }

    function renderForest(d) {
        var g = growthState(d);
        var done = d.forest || [];
        $('hitForestCnt').textContent = done.length;
        var box = $('hitForest');
        box.replaceChildren();

        // Pokok yang sedang membesar sentiasa di hujung; yang lain mengikut tertib masa
        var slots = showAll ? done.length : Math.max(0, FOREST_VISIBLE - 1);
        var shown = done.slice(Math.max(0, done.length - slots));
        shown.forEach(function (t) {
            box.appendChild(forestCard(t.number, fmtDate(t.completedAt), t.points + ' pts \u00B7 ' + fmt2(t.kg) + ' kg', 5, false));
        });
        box.appendChild(forestCard(g.trees + 1, 'growing now', fmt(g.inTree) + ' / ' + g.target + ' pts', g.stage, true));

        var more = $('hitMore');
        if (done.length > FOREST_VISIBLE - 1) {
            more.style.display = '';
            more.textContent = showAll ? 'Show less' : 'Show all (' + done.length + ' trees)';
        } else more.style.display = 'none';

        if (done.length === 0) {
            var empty = el('div', 'hit-empty', 'No completed tree yet. Your first tree grows at ' + g.target + ' points.');
            empty.style.gridColumn = '1 / -1';
            box.insertBefore(empty, box.firstChild);
        }
    }
    $('hitMore').addEventListener('click', function () { showAll = !showAll; if (data) renderForest(data); });

    // ---------- Badges ----------
    function renderBadges(d) {
        var box = $('hitBadges');
        box.replaceChildren();
        var badges = d.badges || [];
        $('hitBadgeCnt').textContent = earnedCount(d) + '/' + badges.length;
        // Lencana yang sudah diperoleh dipaparkan dahulu; susunan asal dikekalkan dalam setiap kumpulan
        var ordered = badges.map(function (b, i) { return { b: b, i: i }; }).sort(function (x, y) {
            return (y.b.earned - x.b.earned) || (x.i - y.i);
        }).map(function (x) { return x.b; });
        ordered.forEach(function (b) {
            var c = el('div', 'hit-badge ' + (b.earned ? 'on' : 'off'));
            c.appendChild(el('div', 'ic', b.icon));
            c.appendChild(el('b', '', b.name));
            c.appendChild(el('span', '', b.desc));
            if (b.earned) c.appendChild(el('em', '', b.monthly ? 'Earned this month' : 'Earned'));
            else c.appendChild(el('em', 'lock', '\uD83D\uDD12 ' + fmt2(b.value) + ' / ' + fmt2(b.max) + (b.unit ? ' ' + b.unit : '')));
            box.appendChild(c);
        });

        // Titik merah jika ada lencana baharu sejak tab ini dibuka kali terakhir
        var seen = getNum(KEY_BADGES), now = earnedCount(d);
        if (seen === null) { setNum(KEY_BADGES, now); seen = now; }
        $('hitDot').style.display = now > seen ? 'block' : 'none';
    }

    // ---------- Render semua ----------
    function render(d) {
        data = d;
        var g = growthState(d);

        // Pokok baharu lengkap dan belum dilihat: tunjuk pokok penuh + banner, buka tab Forest
        var seen = getNum(KEY_TREES);
        var celebrate = seen !== null && g.trees > seen;
        if (seen === null) setNum(KEY_TREES, g.trees);   // lawatan pertama: tiada banner untuk pokok lama

        renderGrowth(d, celebrate);
        renderForest(d);
        renderBadges(d);

        if (celebrate) {
            $('hitBannerText').textContent = '\uD83C\uDF89 Tree #' + g.trees + ' completed! A new seed is ready to be planted.';
            $('hitBanner').classList.add('show');
            $('hitBannerBtn').onclick = function () {
                setNum(KEY_TREES, g.trees);
                $('hitBanner').classList.remove('show');
                renderGrowth(d, false);
                openTab('g');
            };
            openTab('f');
        }
    }

    function load() {
        fetch(API, { credentials: 'same-origin', cache: 'no-store' })
            .then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            })
            .then(function (j) {
                if (!j || !j.success || !j.data) throw new Error('Invalid response');
                $('hitError').style.display = 'none';
                render(j.data);
            })
            .catch(function (err) {
                console.error('Impact tree error:', err);
                setTree('loading', 'Unavailable', 0, '-', 'Impact Tree could not be loaded.');
                $('hitError').textContent = 'Unable to load Impact Tree data. Check the server and the Quality Check database.';
                $('hitError').style.display = 'block';
            });
    }

    load();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
    window.refreshImpactTree = load;
})();
