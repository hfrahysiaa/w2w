
(function () {

    'use strict';

    const stages = [
        { min: 0, name: 'Seed', next: 1 },
        { min: 1, name: 'Sprout', next: 5 },
        { min: 5, name: 'Seedling', next: 10 },
        { min: 10, name: 'Growing Plant', next: 20 },
        { min: 20, name: 'Blooming Plant', next: 30 },
        { min: 30, name: 'Mature Tree', next: null }
    ];

    function drawPlant(level) {

        let plant = '';

        if (level === 0) {

            plant = `
                <ellipse cx="100" cy="143"
                    rx="10" ry="6"
                    fill="#AD8957"/>
            `;

        } else {

            const heights = [145, 115, 88, 58, 35, 25];

            plant = `
                <path
                    d="M100 155 Q94 100 100 ${heights[level]}"
                    stroke="#648254"
                    stroke-width="6"
                    stroke-linecap="round"
                    fill="none"/>

                <path
                    d="M100 135 Q65 137 65 108
                       Q95 104 100 135Z"
                    fill="#92B56D"/>

                <path
                    d="M100 123 Q105 94 137 100
                       Q131 127 100 123Z"
                    fill="#648254"/>
            `;

            if (level >= 2) {

                plant += `
                    <path
                        d="M100 106 Q68 106 65 79
                           Q93 76 100 106Z"
                        fill="#739953"/>

                    <path
                        d="M100 94 Q111 66 140 75
                           Q131 99 100 94Z"
                        fill="#A1BB78"/>
                `;
            }

            if (level >= 3) {

                plant += `
                    <path
                        d="M100 76 Q61 78 55 48
                           Q91 42 100 76Z"
                        fill="#648254"/>

                    <path
                        d="M100 64 Q115 34 150 46
                           Q137 73 100 64Z"
                        fill="#8CAD65"/>

                    <path
                        d="M100 60 Q78 33 100 14
                           Q123 34 100 60Z"
                        fill="#A1BB78"/>
                `;
            }

            if (level === 4) {

                plant += `
                    <g fill="#E5A3A3">
                        <circle cx="65" cy="48" r="12"/>
                        <circle cx="140" cy="45" r="12"/>
                        <circle cx="100" cy="22" r="12"/>
                    </g>

                    <g fill="#F5D77D">
                        <circle cx="65" cy="48" r="5"/>
                        <circle cx="140" cy="45" r="5"/>
                        <circle cx="100" cy="22" r="5"/>
                    </g>
                `;
            }

            if (level === 5) {

                plant = `
                    <path
                        d="M100 155 L100 55
                           M100 120 L65 65
                           M100 110 L140 65"
                        stroke="#856747"
                        stroke-width="10"
                        stroke-linecap="round"
                        fill="none"/>

                    <circle cx="63" cy="65"
                        r="30" fill="#648254"/>

                    <circle cx="137" cy="64"
                        r="32" fill="#83A45E"/>

                    <circle cx="100" cy="36"
                        r="36" fill="#96B471"/>

                    <circle cx="100" cy="79"
                        r="35" fill="#648254"/>

                    <circle cx="51" cy="91"
                        r="22" fill="#83A45E"/>

                    <circle cx="151" cy="90"
                        r="23" fill="#96B471"/>
                `;
            }
        }

        return `
            <svg viewBox="0 0 200 220"
                role="img"
                aria-label="${stages[level].name}">

                <ellipse cx="100" cy="200"
                    rx="54" ry="7"
                    fill="#D8DFCE"/>

                ${plant}

                <path
                    d="M59 155 L70 195
                       Q100 204 130 195
                       L141 155Z"
                    fill="#B97D59"/>

                <rect x="53" y="148"
                    width="94" height="15"
                    rx="5" fill="#CC936D"/>

            </svg>
        `;
    }

    window.updatePlantGrowth = function (data) {

        const count = Number(data.currentTreeClaims);
        const streak = Number(data.currentStreak);
        const totalTrees = Number(data.totalTreesEarned);

        if (
            data.currentTreeClaims == null ||
            data.currentStreak == null ||
            data.totalTreesEarned == null ||
            !Number.isFinite(count) ||
            !Number.isFinite(streak) ||
            !Number.isFinite(totalTrees)
        ) {

            document.getElementById(
                'plantMessage'
            ).textContent =
                'Growth information unavailable.';

            return;
        }

        let level = 0;

        stages.forEach((stage, index) => {

            if (count >= stage.min) {
                level = index;
            }

        });

        const stage = stages[level];

        document.getElementById(
            'plantDisplay'
        ).innerHTML = drawPlant(level);

        document.getElementById(
            'plantLevel'
        ).textContent = `LEVEL ${level + 1}`;

        document.getElementById(
            'plantName'
        ).textContent = stage.name;

        document.getElementById(
            'completedClaims'
        ).textContent = count;

        document.getElementById(
            'currentStreak'
        ).textContent = streak;

        document.getElementById(
    'totalTreesEarned'
).textContent = totalTrees;

        document.getElementById(
            'plantMessage'
        ).textContent =
            `${count} / 30 completed claims for this tree`;

        const progress = stage.next === null
            ? 100
            : Math.min(100, count / 30 * 100);

        document.getElementById(
            'plantProgress'
        ).style.width = `${progress}%`;

                document.getElementById(
            'nextPlantGoal'
        ).textContent = stage.next === null

            ? 'Congratulations! You have grown a tree. Your next tree starts with your next completed claim.'

            : `${30 - count} more completed claim(s) to grow your tree.`;

        // PASTE TREE HISTORY CODE HERE

        // Display tree completion history
        const historyContainer = document.getElementById(
            'treeHistoryList'
        );

        if (historyContainer) {

            const history = Array.isArray(data.treeHistory)
                ? data.treeHistory
                : [];

            if (history.length === 0) {

                historyContainer.innerHTML = `
                    <div class="tree-history-empty">
                        🌱 You have not earned a fully grown tree yet.
                        Keep completing claims to grow your first tree!
                    </div>
                `;

            } else {

                historyContainer.innerHTML = history.map(tree => {

                    const completedDate = new Date(
                        tree.treeCompletedAt
                    ).toLocaleDateString('en-MY', {
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                        timeZone: 'Asia/Kuala_Lumpur'
                    });

                    return `
                        <div class="tree-history-item">

                            <div>
                                <strong>
                                    🌳 Tree ${Math.floor(Number(tree.treeNumber) / 30)}
                                </strong>

                                <small>
                                    Completed on ${completedDate}
                                </small>
                            </div>

                            <span>🏆</span>

                        </div>
                    `;

                }).join('');

            }

        }

    };

})();
