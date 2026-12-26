// ==UserScript==
// @name         Gentoo Bugzilla bug assignment helper
// @namespace    https://github.com/mgorny/bug-assign-user-js
// @version      11
// @description  Helper to suggest proper assignees for a bug
// @author       Michał Górny, Mart Raudsepp
// @match        https://bugs.gentoo.org/*
// ==/UserScript==

(function()
{
    'use strict';

    // current package list
    var packageList = [];
    // object where keys are packages and values are maintainer lists from json
    var maintainers = {};
    // object where keys are maintainer emails and values are objects with maint boxes
    var maintElems = {};
    // object where keys are packages and values are maintainer groups
    var maintGroups = {};
    // object where keys are packages and values are upstream maintainers
    // with cc-on-bugs="yes" (GLEP 67/68)
    var upstreamMaintainers = {};
    // object where keys are packages and values are lists of
    // <straight-to-stable/> restrictions ('' for the whole package)
    var straightToStablePkgs = {};
    // number of requests in progress
    var reqInProgress = 0;
    // bumped by every refresh; responses to older refreshes are cached
    // but not shown
    var generation = 0;
    // object where keys are packages and values are the parsed
    // metadata.xml contents, or null if it is missing or unusable
    var metadataCache = {};

    // create the outer box used to contain bug assignment data
    function createBox()
    {
        var top = document.querySelector('#bz_show_bug_column_2 tbody');
        if (top !== null)
        {
            // bug edit form
            var tr = document.createElement('tr');
            tr.innerHTML += ('<th class="field_label">Maintainers:</th><td>' +
                             '<form action="#"><table id="bug-assign-table">' +
                             '</table></form></td>');
            top.appendChild(tr);
        }
        else
        {
            // bug file form
            var over = document.querySelector('#field_container_bug_status + td + td');
            var newRowSpan = over.rowSpan - 1;
            over.rowSpan = 1;

            var left = document.querySelector('#field_label_assigned_to + td');
            left.colSpan = 1;

            var th = document.createElement('th');
            th.className = 'field_label';
            th.textContent = 'Maintainers:';
            left.parentNode.appendChild(th);

            var td = document.createElement('td');
            td.rowSpan = newRowSpan;
            td.innerHTML = ('<form action="#"><table id="bug-assign-table">' +
                            '</table></form>');
            left.parentNode.appendChild(td);
        }
    }

    // add triggers for auto-updates where appropriate
    function addTriggers()
    {
        // summary edits
        var summaryInput = document.getElementById('short_desc');
        summaryInput.addEventListener('keyup', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            ev.target.bugARefreshTimeout = window.setTimeout(updatePackages, 2000);
        });
        summaryInput.addEventListener('change', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            updatePackages();
        });

        // assignee edits
        var assignInput = document.getElementById('assigned_to');
        assignInput.addEventListener('keyup', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            ev.target.bugARefreshTimeout = window.setTimeout(syncMaintainerStatesToBug, 2000);
        });
        assignInput.addEventListener('change', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            syncMaintainerStatesToBug();
        });

        // assignee reset
        var assignReset = document.getElementById('set_default_assignee');
        if (assignReset !== null)
            assignReset.addEventListener('change', syncMaintainerStatesToBug);

        // 'add cc' edits
        var newCCInput = document.getElementById('newcc');
        if (newCCInput === null)
            newCCInput = document.getElementById('cc');
        newCCInput.addEventListener('keyup', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            ev.target.bugARefreshTimeout = window.setTimeout(syncMaintainerStatesToBug, 2000);
        });
        newCCInput.addEventListener('change', function(ev) {
            if ('bugARefreshTimeout' in ev.target)
                window.clearTimeout(ev.target.bugARefreshTimeout);
            syncMaintainerStatesToBug();
        });

        // cc removal list
        var removeCCBox = document.getElementById('removecc');
        if (removeCCBox !== null)
        {
            removeCCBox.addEventListener('change', syncMaintainerStatesToBug);
            var removeCCSelect = document.getElementById('cc');
            removeCCSelect.addEventListener('change', syncMaintainerStatesToBug);
        }
    }

    // perform brace expansion
    function performBraceExpansion(s)
    {
        var words = s.split(/[\s]/);
        var braceExpansion = true;

        while (braceExpansion)
        {
            var expanded = [];
            braceExpansion = false;

            for (var i = 0; i < words.length; ++i)
            {
                var m = words[i].match(/^(.*){([^}]*,[^}]*)}(.*)$/);
                if (m)
                {
                    var spl = m[2].split(',');
                    for (var j = 0; j < spl.length; ++j)
                        expanded.push(m[1] + spl[j] + m[3]);
                    braceExpansion = true;
                }
                else
                    expanded.push(words[i]);
            }

            words = expanded;
        }

        return words.join(' ');
    }

    // find package names in summary and return them as array
    // TODO: support brace expansion
    function getPackageNames()
    {
        var summ = performBraceExpansion(document.getElementById('short_desc').value);
        var words = summ.split(/[\s,;\[\]:]/);
        var pnames = [];
        for (var i = 0; i < words.length; ++i)
        {
            // strip leading and trailing symbols
            var cpv = words[i].replace(/^\W*/, '').replace(/[^\w+]*$/, '');

            // category/package(-version)?
            if (cpv.match(/^\w[\w+.-]*\/\w[\w+-]*(-\d+(\.\d+)*[a-z]?((_alpha|_beta|_pre|_rc|_p)\d*)*(-r\d+)?)?$/))
            {
                // strip the version if any
                var cp = cpv.replace(/-\d+(\.\d+)*[a-z]?((_alpha|_beta|_pre|_rc|_p)\d*)*(-r\d+)?$/, '');
                if (!pnames.includes(cp))
                {
                    pnames.push(cp);
                }
            }
        }

        return pnames;
    }

    // fill in the maintainer table using data from 'maintainers' object
    function updateMaintainerTable()
    {
        var topbox = document.getElementById('bug-assign-table');
        topbox.innerHTML = '';

        var a, tr, td, input;

        // header row
        tr = document.createElement('tr');
        topbox.appendChild(tr);
        td = document.createElement('th');
        tr.appendChild(td);
        td = document.createElement('th');
        td.textContent = 'A';
        td.style = 'text-align: center';
        tr.appendChild(td);
        td = document.createElement('th');
        td.textContent = 'CC';
        td.style = 'text-align: center';
        tr.appendChild(td);

        // reset
        maintElems = {};
        maintGroups = {};

        // use the original package list to preserve order
        for (var i = 0; i < packageList.length; ++i)
        {
            var pkg = packageList[i];
            if (!(pkg in maintainers))
                continue;

            tr = document.createElement('tr');
            topbox.appendChild(tr);

            td = document.createElement('th');
            if (pkg != '_special') {
                a = document.createElement('a');
                a.href = 'https://packages.gentoo.org/packages/' + pkg;
                a.textContent = pkg;
                td.appendChild(a);

                var sts = straightToStablePkgs[pkg];
                if (sts.length > 0)
                {
                    var stsLabel = document.createElement('small');
                    stsLabel.style = 'padding-left: .5em; font-weight: normal';
                    stsLabel.textContent = '[straight-to-stable]';
                    stsLabel.title = sts.map(function (r) {
                        return r === '' ? 'all versions' : r;
                    }).join(', ');
                    td.appendChild(stsLabel);
                }
            }
            td.style = 'text-align: left; border-top: 1px dashed black';
            tr.appendChild(td);

            td = document.createElement('td');
            td.style = 'text-align: center; border-top: 1px dashed black';
            var groupA = document.createElement('input');
            groupA.type = 'checkbox';
            if (pkg == '_special')
                groupA.style = 'display: none';
            groupA.maintainers = [];
            groupA.pkg = pkg;
            groupA.addEventListener('change', groupAssignExplicitChange);
            td.appendChild(groupA);
            tr.appendChild(td);

            td = document.createElement('td');
            td.style = 'text-align: center; border-top: 1px dashed black';
            var groupCC = document.createElement('input');
            if (pkg == '_special')
                groupCC.style = 'display: none';
            groupCC.type = 'checkbox';
            groupCC.maintainers = [];
            groupCC.pkg = pkg;
            groupCC.addEventListener('change', groupCCExplicitChange);
            td.appendChild(groupCC);
            tr.appendChild(td);

            maintGroups[pkg] = {
                'a': groupA,
                'cc': groupCC
            };

            // check for maintainer-needed packages
            if (maintainers[pkg].length === 0)
            {
                maintainers[pkg] = [
                    {
                        'email': 'maintainer-needed@gentoo.org'
                    }
                ];
            }

            // GLEP 67: upstream maintainers with cc-on-bugs="yes" are
            // CC-ed after all Gentoo maintainers, never assigned
            var pkgMaints = maintainers[pkg].slice();
            var upstreams = upstreamMaintainers[pkg] || [];
            for (var u = 0; u < upstreams.length; ++u)
            {
                var dup = pkgMaints.some(function (x) {
                    return x.email == upstreams[u].email;
                });
                if (!dup)
                    pkgMaints.push(upstreams[u]);
            }

            for (var m = 0; m < pkgMaints.length; ++m)
            {
                var mdata = pkgMaints[m];
                tr = document.createElement('tr');
                topbox.appendChild(tr);

                if (!(mdata.email in maintElems))
                {
                    maintElems[mdata.email] = {
                        'a': [],
                        'cc': []
                    };
                }

                var full_name = '';
                if (mdata.name != null)
                    full_name = mdata.name + ' ';
                full_name += '<' + mdata.email + '>';

                td = document.createElement('td');
                var maintText = document.createElement('span');
                maintText.style = 'padding-left: 1em;';
                maintText.textContent = mdata.email;
                maintText.title = full_name;
                td.appendChild(maintText);

                var roleText = maintainerRoleText(mdata);
                if (roleText !== null)
                {
                    var role = document.createElement('small');
                    role.style = 'padding-left: .5em; font-style: italic';
                    role.textContent = '(' + roleText + ')';
                    td.appendChild(role);
                }

                var small = document.createElement('small');
                small.style = 'padding-left: .5em';
                var a = document.createElement('a');
                a.href = 'https://bugs.gentoo.org/custom_userhistory.cgi?matchstr=' + encodeURIComponent(mdata.email);
                a.textContent = '[h]';
                small.appendChild(a);
                a = document.createElement('a');
                a.href = 'https://bugs.gentoo.org/buglist.cgi?quicksearch=ALL%20assignee%3A' + encodeURIComponent(mdata.email);
                a.textContent = '[a]';
                small.appendChild(a);
                a = document.createElement('a');
                a.href = 'https://bugs.gentoo.org/buglist.cgi?quicksearch=ALL%20cc%3A' + encodeURIComponent(mdata.email);
                a.textContent = '[cc]';
                small.appendChild(a);
                td.appendChild(small);
                tr.appendChild(td);

                td = document.createElement('td');
                td.style = 'text-align: center';
                input = document.createElement('input');
                input.type = 'checkbox';
                input.email = mdata.email;
                input.groupA = groupA;
                input.groupCC = groupCC;
                if (mdata.upstream)
                {
                    input.disabled = true;
                    input.title = 'Upstream maintainers are CC-ed only';
                }
                maintElems[mdata.email].a.push(input);
                input.addEventListener('change', maintainerAssignExplicitChange);
                td.appendChild(input);
                tr.appendChild(td);

                td = document.createElement('td');
                td.style = 'text-align: center';
                input = document.createElement('input');
                input.type = 'checkbox';
                input.email = mdata.email;
                input.groupA = groupA;
                input.groupCC = groupCC;
                maintElems[mdata.email].cc.push(input);
                input.addEventListener('change', maintainerCCExplicitChange);
                td.appendChild(input);
                tr.appendChild(td);

                groupA.maintainers.push(mdata.email);
                groupCC.maintainers.push(mdata.email);

                if (mdata.description != null)
                {
                    tr = document.createElement('tr');
                    topbox.appendChild(tr);
                    td = document.createElement('td');
                    td.style = 'padding-left: 10px; padding-bottom: 5px; font-size: 60%;';
                    td.textContent = mdata.description;
                    tr.appendChild(td);
                }
            }
        }

        syncMaintainerStatesToBug();
    }

    // short description of the maintainer's role, or null if none
    function maintainerRoleText(mdata)
    {
        if (mdata.upstream)
            return 'upstream';
        switch (mdata.proxied)
        {
            case 'yes':
                return 'proxied';
            case 'proxy':
                return 'proxy';
            case 'maintainer-and-proxy':
                return 'maintainer and proxy';
        }
        return null;
    }

    // Set all maintainer checkboxes to a specific state
    // @email: maintainer's e-mail
    // @which: 'a' or 'cc'
    // @state: true or false
    function setMaintainerCheckBox(email, which, state)
    {
        for (var i in maintElems[email][which])
        {
            maintElems[email][which][i].checked = state;
        }
    }

    // Set all maintainer 'a' or 'cc' checkboxes to a specific state,
    // then unset the second checkboxes if necessary.
    // @email: maintainer's email
    // @which: 'a' or 'cc', the one causing the change
    // @state: true or false
    function setBothMaintainerCheckBoxes(email, which, state)
    {
        setMaintainerCheckBox(email, which, state);
        if (state)
            setMaintainerCheckBox(email, which == 'a' ? 'cc' : 'a', !state);
    }

    // unset A states on all assignees except for the excluded one
    // but CC them if they were assignees before
    function clearAllOtherAssignees(exclude)
    {
        for (var m in maintElems)
        {
            if (m == exclude)
                continue;

            if (maintElems[m].a[0].checked)
            {
                setMaintainerCheckBox(m, 'cc', true);
                alterCCList(m, true);
            }
            setMaintainerCheckBox(m, 'a', false);
        }
    }

    // Alter the CC list on the bug to include/exclude specified email
    function alterCCList(email, state)
    {
        var unCCBox = document.getElementById('removecc');
        var foundInCC = false;
        if (unCCBox !== null)
        {
            var unCCList = document.querySelectorAll('#cc option');
            for (var i = 0; i < unCCList.length; ++i)
            {
                if (unCCList[i].value == email)
                {
                    unCCList[i].selected = !state;
                    // if we want him removed, ensure the checkbox is checked
                    if (!state)
                        unCCBox.checked = true;
                    foundInCC = true;
                }
            }
        }

        var newCCInput = document.getElementById('newcc');
        if (newCCInput === null)
            newCCInput = document.getElementById('cc');
        // Bugzilla splits this field on commas and semicolons and trims each entry
        var newCC = newCCInput.value.trim().split(/\s*[,;]\s*/);
        // first, clean up the list from any occurrences of email and empty items
        newCC = newCC.filter(function (val) { return val && val != email; });
        // then, add just one if requested and not in CC already
        if (state && !foundInCC)
            newCC.push(email);
        newCCInput.value = newCC.join(', ');
    }

    // Set new assignee for the bug
    function alterAssignee(value)
    {
        var assignInput = document.getElementById('assigned_to');
        assignInput.value = value;
        // expand the edit
        var editButton = document.getElementById('bz_assignee_edit_action');
        if (editButton !== null)
            editButton.click();
        var resetAssign = document.getElementById('set_default_assignee');
        if (resetAssign !== null)
            resetAssign.checked = false;
    }

    // Handle an explicit change of 'a' input
    function maintainerAssignExplicitChange(ev)
    {
        // update checkboxes!
        setBothMaintainerCheckBoxes(ev.target.email, 'a', ev.target.checked);
        clearAllOtherAssignees(ev.target.email);

        // set new assignee
        alterAssignee(ev.target.checked ? ev.target.email : '');

        // remove new assignee from CC
        if (ev.target.checked)
            alterCCList(ev.target.email, false);

        // always uncheck group controls
        ev.target.groupA.checked = false;
        ev.target.groupCC.checked = false;
    }

    // Handle an explicit change of 'cc' input
    function maintainerCCExplicitChange(ev)
    {
        // un-assign if he was an assignee
        if (maintElems[ev.target.email].a[0].checked)
            alterAssignee('');

        // update checkboxes!
        setBothMaintainerCheckBoxes(ev.target.email, 'cc', ev.target.checked);

        // update the CC list
        alterCCList(ev.target.email, ev.target.checked);

        // always uncheck group controls
        ev.target.groupA.checked = false;
        ev.target.groupCC.checked = false;
    }

    // Handle an explicit change of 'a' group
    function groupAssignExplicitChange(ev)
    {
        // store checked state as it will be cleaned
        var groupChecked = ev.target.checked;

        // mark all maintainers appropriately
        for (var i = 0; i < ev.target.maintainers.length; ++i)
        {
            var m = maintElems[ev.target.maintainers[i]];
            var mty = null;
            if (groupChecked)
                // entry 0 is a Gentoo maintainer or maintainer-needed@;
                // upstream CCs come last
                mty = i === 0 ? 'a' : 'cc';
            else
            {
                if (m.a[0].checked)
                    mty = 'a';
                else if (m.cc[0].checked)
                    mty = 'cc';
            }

            if (mty !== null)
            {
                m[mty][0].checked = groupChecked;
                if (mty == 'a')
                    maintainerAssignExplicitChange({'target': m[mty][0]});
                else
                    maintainerCCExplicitChange({'target': m[mty][0]});
            }
        }

        if (groupChecked)
        {
            // restore the checkbox and clean 'a' from other groups
            for (var pkg in maintGroups)
            {
                if (pkg == ev.target.pkg)
                    maintGroups[pkg].a.checked = true;
                else if (maintGroups[pkg].a.checked)
                {
                    maintGroups[pkg].a.checked = false;
                    maintGroups[pkg].cc.checked = true;
                }
            }
        }
    }

    // Handle an explicit change of 'cc' group
    function groupCCExplicitChange(ev)
    {
        // store checked state as it will be cleaned
        var groupChecked = ev.target.checked;

        // mark all maintainers appropriately
        for (var i = 0; i < ev.target.maintainers.length; ++i)
        {
            var m = maintElems[ev.target.maintainers[i]];
            var mty = m.a[0].checked ? 'a' : 'cc';

            m[mty][0].checked = groupChecked;
            if (mty == 'a')
                maintainerAssignExplicitChange({'target': m[mty][0]});
            else
                maintainerCCExplicitChange({'target': m[mty][0]});
        }

        // restore the checkbox
        if (groupChecked)
            maintGroups[ev.target.pkg].cc.checked = true;
    }

    // Update maintainer checkbox states according to bug info
    function syncMaintainerStatesToBug()
    {
        var i;

        // get the assignee
        var assignReset = document.getElementById('set_default_assignee');
        var assignInput = document.getElementById('assigned_to');
        var assignee;
        if (assignReset === null || !assignReset.checked)
            assignee = assignInput.value.trim();

        // get all CC-es into completeCCList
        var newCCInput = document.getElementById('newcc');
        if (newCCInput === null)
            newCCInput = document.getElementById('cc');
        // Bugzilla splits this field on commas and semicolons and trims each entry
        var completeCCList = newCCInput.value.trim().split(/\s*[,;]\s*/);
        var unCCBox = document.getElementById('removecc');
        if (unCCBox !== null)
        {
            var unCCList = document.querySelectorAll('#cc option');
            for (i = 0; i < unCCList.length; ++i)
            {
                if (!(unCCList[i].selected && unCCBox.checked))
                    completeCCList.push(unCCList[i].value);
            }
        }

        // update maintainer states
        for (var m in maintElems)
        {
            var foundInCC = false;
            for (i = 0; i < completeCCList.length; ++i)
            {
                if (completeCCList[i] == m)
                    foundInCC = true;
            }

            // fun fact: here we can actually check box 'a' and 'cc'
            setMaintainerCheckBox(m, 'a', assignee == m);
            setMaintainerCheckBox(m, 'cc', foundInCC);
        }
    }

    // return the text of the first child element named tag, or null
    function childText(elem, tag)
    {
        for (var i = 0; i < elem.children.length; ++i)
        {
            if (elem.children[i].tagName == tag)
                return elem.children[i].textContent.trim();
        }
        return null;
    }

    // convert a metadata.xml <maintainer/> element into a maintainer object
    function parseMaintainer(elem)
    {
        return {
            'email': childText(elem, 'email'),
            'name': childText(elem, 'name'),
            'description': childText(elem, 'description'),
            'proxied': elem.getAttribute('proxied')
        };
    }

    // Parse a metadata.xml document into an object holding its
    // maintainers, upstream CCs and straight-to-stable restrictions.
    // Returns null if the document is not usable.
    function parseMetadata(doc)
    {
        if (doc === null || doc.documentElement.tagName != 'pkgmetadata')
            return null;
        var pkgmetadata = doc.documentElement;

        var results = [];
        var upstreamCCs = [];
        var straightToStable = [];
        for (var i = 0; i < pkgmetadata.children.length; ++i) {
            var child = pkgmetadata.children[i];
            if (child.tagName == 'maintainer')
                results.push(parseMaintainer(child));
            else if (child.tagName == 'upstream')
            {
                for (var j = 0; j < child.children.length; ++j)
                {
                    var um = child.children[j];
                    if (um.tagName != 'maintainer' ||
                        um.getAttribute('cc-on-bugs') != 'yes')
                    {
                        continue;
                    }
                    var umdata = parseMaintainer(um);
                    // GLEP 68 requires <email/>, but this
                    // is remote data: skip invalid entries
                    if (umdata.email === null)
                        continue;
                    umdata.upstream = true;
                    upstreamCCs.push(umdata);
                }
            }
            else if (child.tagName == 'straight-to-stable')
                straightToStable.push(child.getAttribute('restrict') || '');
        }
        return {
            'maintainers': results,
            'upstream': upstreamCCs,
            'straightToStable': straightToStable
        };
    }

    // Make the parsed metadata of pkg available to updateMaintainerTable()
    function storeMetadata(pkg, data)
    {
        if (!data)
            return;
        maintainers[pkg] = data.maintainers;
        upstreamMaintainers[pkg] = data.upstream;
        straightToStablePkgs[pkg] = data.straightToStable;
    }

    // Issue an xmlHttpRequest for maintainers of package pkg, unless
    // they are already cached.
    // Triggers updateMaintainerTable() when all requests are finished
    function fetchMaintainersForPackage(pkg)
    {
        if (pkg in metadataCache)
        {
            storeMetadata(pkg, metadataCache[pkg]);
            return;
        }

        var gen = generation;
        var xmlhttp = new XMLHttpRequest();
        xmlhttp.onreadystatechange = function() {
            if (xmlhttp.readyState != 4)
                return;
            try
            {
                // cache definite answers, but retry other errors
                if (xmlhttp.status == 200)
                    metadataCache[pkg] = parseMetadata(xmlhttp.responseXML);
                else if (xmlhttp.status == 404)
                    metadataCache[pkg] = null;
                // TODO: report 404 and other errors
            }
            finally
            {
                if (gen == generation)
                {
                    storeMetadata(pkg, metadataCache[pkg]);
                    if (--reqInProgress === 0)
                        updateMaintainerTable();
                }
            }
        };
        ++reqInProgress;
        xmlhttp.overrideMimeType("application/xml");
        // TODO: Gentoo gitweb is hitting CORS restrictions
        //xmlhttp.open('GET', 'https://gitweb.gentoo.org/repo/gentoo.git/plain/' + pkg + '/metadata.xml', true);
        xmlhttp.open('GET', 'https://raw.githubusercontent.com/gentoo/gentoo/master/' + pkg + '/metadata.xml', true);
        xmlhttp.send();
    }

    // trigger asynchronous maintainer list update
    function updatePackages()
    {
        var topbox = document.getElementById('bug-assign-table');
        packageList = getPackageNames();

        // show a status row; the old rows stay usable until the redraw
        if (!topbox.querySelector('.bug-assign-status'))
        {
            var statusCell = topbox.insertRow(0).insertCell();
            statusCell.className = 'bug-assign-status';
            statusCell.colSpan = 3;
            statusCell.textContent = 'Update in progress...';
        }
        ++generation;
        reqInProgress = 0;
        maintainers = {};
        upstreamMaintainers = {};
        straightToStablePkgs = {};

        for (var i in packageList)
            fetchMaintainersForPackage(packageList[i]);
        // add the entry for special addresses
        addSpecialAddresses();

        // nothing to wait for if no packages or all of them were cached
        if (reqInProgress === 0)
            updateMaintainerTable();
    }

    // add special addresses that are displayed for all bugs
    function addSpecialAddresses()
    {
        packageList.push('_special');
        maintainers['_special'] = [
            {
                'email': 'cross@gentoo.org',
            },
            {
                'email': 'licenses@gentoo.org',
            },
            {
                'email': 'maintainer-needed@gentoo.org',
            },
            {
                'email': 'maintainer-wanted@gentoo.org',
            },
            {
                'email': 'prefix@gentoo.org',
            },
            {
                'email': 'proxy-maint@gentoo.org',
            },
            {
                'email': 'qa@gentoo.org',
            },
            {
                'email': 'security@gentoo.org',
            },
            {
                'email': 'treecleaner@gentoo.org',
            },
        ];
    }

    // @match covers all of bugs.gentoo.org, including pages without a bug
    // form and bugs viewed while logged out
    if (document.getElementById('short_desc') === null ||
        document.getElementById('assigned_to') === null)
    {
        return;
    }

    createBox();
    addTriggers();
    updatePackages();
})();
