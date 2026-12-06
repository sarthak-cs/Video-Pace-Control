
const speedInput = document.getElementById("speedInput");
const speedSlider = document.getElementById("speedSlider");
const currentSpeedDisplay = document.getElementById("currentSpeed");

const applyBtn = document.getElementById("applyBtn");
const resetBtn = document.getElementById("resetBtn");
const increaseBtn = document.getElementById("increaseBtn");
const decreaseBtn = document.getElementById("decreaseBtn");
const stepSelect = document.getElementById("stepSelect");

const statusText = document.getElementById("statusText");
const statusIndicator = document.getElementById("statusIndicator");
const videoInfo = document.getElementById("videoInfo");

const presetButtons = document.querySelectorAll("[data-speed]");

const prefInfo = document.getElementById("prefInfo");
const clearTabBtn = document.getElementById("clearTabBtn");
const saveSiteBtn = document.getElementById("saveSiteBtn");
const clearSiteBtn = document.getElementById("clearSiteBtn");

const overlayToggle = document.getElementById("overlayToggle");
const overlayStatus = document.getElementById("overlayStatus");

let floatingOverlayEnabled = true;

let currentTabId = null;
let currentSpeed = 1;

// True from the first slider value change (pointer or keyboard) until the
// interaction ends (change, pointerup, pointercancel or focus loss).
// Status polling must not overwrite the slider or input meanwhile.
let isSliderInteracting = false;

// Incremented on every user speed change and slider input. A status request
// that was sent under an older generation carries an out-of-date speed.
let speedGeneration = 0;


function updateDisplay(speed) {
    currentSpeed = Number(speed);

    currentSpeedDisplay.textContent = currentSpeed.toFixed(2);
    speedInput.value = currentSpeed.toFixed(2);
    speedSlider.value = Math.min(16, Math.max(0.1, currentSpeed));

    presetButtons.forEach(button => {
        button.classList.toggle(
            "active",
            Math.abs(Number(button.dataset.speed) - currentSpeed) < 0.001
        );
    });
}


// Show the tab speed and the saved website speed (null/undefined = none).
function updatePreferenceInfo(tabSpeed, siteSpeed) {
    const hasTab = Number.isFinite(tabSpeed);
    const hasSite = Number.isFinite(siteSpeed);

    prefInfo.textContent =
        `Tab: ${hasTab ? tabSpeed.toFixed(2) + "x" : "none"} · ` +
        `Site: ${hasSite ? siteSpeed.toFixed(2) + "x" : "none"}`;

    clearTabBtn.disabled = !hasTab;
    clearSiteBtn.hidden = !hasSite;
}

function updateStatus(text, color) {
    statusText.textContent = text;
    statusIndicator.style.background = color;
}

// `options` ({ frameId }) targets a single frame; without it the message goes
// to every frame of the tab and the first reply wins.
function sendMessage(message, options) {
    return new Promise((resolve, reject) => {
        const callback = response => {
            if (chrome.runtime.lastError) {
                reject(chrome.runtime.lastError);
                return;
            }

            resolve(response);
        };

        if (options) {
            chrome.tabs.sendMessage(currentTabId, message, options, callback);
        } else {
            chrome.tabs.sendMessage(currentTabId, message, callback);
        }
    });
}

function updateOverlayToggle(enabled) {
    floatingOverlayEnabled = enabled;

    overlayToggle.classList.toggle("active", enabled);

    overlayToggle.setAttribute(
        "aria-pressed",
        String(enabled)
    );

    overlayStatus.textContent = enabled ? "Enabled" : "Disabled";
}

async function setOverlayEnabled(enabled) {
    updateOverlayToggle(enabled);

    await chrome.storage.local.set({
        floatingOverlayEnabled: enabled
    });
}
overlayToggle.addEventListener("click", () => {
    setOverlayEnabled(!floatingOverlayEnabled);
});

async function refreshStatus() {
    // The generation this request belongs to.
    const generation = speedGeneration;

    try {
        let response;

        try {
            response = await sendMessage({
                action: "GET_STATUS"
            });
        } catch (error) {
            // Frames without a video stay silent, so no reply means that no
            // frame has a video, or that there is no content script at all.
            // Only the top frame can tell which. If it cannot answer either,
            // this rejects into the outer catch ("Page unavailable").
            const info = await sendMessage(
                { action: "GET_TAB_INFO" },
                { frameId: 0 }
            );

            response = {
                success: info?.success,
                speed: info?.speed,
                videoCount: 0,
                activeVideos: 0,
                mixedSpeeds: false,
                tabSpeed: info?.tabSpeed,
                siteSpeed: info?.siteSpeed
            };
        }

        if (!response?.success) {
            throw new Error("Unable to retrieve status.");
        }

        // The user changed the speed after this request was sent, so the
        // speed (and mixed-speed state) in this response is out of date.
        const isStale = generation !== speedGeneration;

        if (!isStale && !isSliderInteracting) {
            updateDisplay(response.speed);
        }

        videoInfo.textContent =
            `${response.activeVideos} playing · ${response.videoCount} detected`;

        if (isStale) return;

        updatePreferenceInfo(response.tabSpeed, response.siteSpeed);

        if (response.mixedSpeeds) {
            updateStatus("Mixed video speeds", "#eab308");
        } else if (response.videoCount > 0) {
            updateStatus("Video detected", "#22c55e");
        } else {
            updateStatus("No video found", "#eab308");
        }

    } catch (error) {
        updateStatus("Page unavailable", "#ef4444");
        videoInfo.textContent = "Cannot access this page";
    }
}

async function setSpeed(speed) {
    speed = Number(speed);

    if (!Number.isFinite(speed) || speed < 0.1 || speed > 16) {
        updateStatus("Invalid speed", "#ef4444");
        return;
    }

    // A user speed change makes every older status request stale.
    const generation = ++speedGeneration;

    try {
        const response = await sendMessage({
            action: "SET_SPEED",
            speed
        });

        if (!response?.success) {
            throw new Error("Speed could not be applied.");
        }

        // Skip if the user changed the speed again while this was in flight.
        if (generation === speedGeneration) {
            updateDisplay(response.speed);
        }

        await refreshStatus();

    } catch (error) {
        updateStatus("Could not apply speed", "#ef4444");
    }
}


const remainingTimeElement =
    document.getElementById("remainingTime");

async function updateVideoTimeInfo() {
    try {
        const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true
        });

        if (!tab?.id) {
            remainingTimeElement.textContent = "--:--";
            return;
        }

        const info = await chrome.tabs.sendMessage(tab.id, {
            action: "GET_TIME_INFO"
        });

        remainingTimeElement.textContent =
            info?.success ? info.remaining : "--:--";

    } catch (error) {
        remainingTimeElement.textContent = "--:--";
    }
}

// Update once immediately and then every second.

updateVideoTimeInfo();

setInterval(
    updateVideoTimeInfo,
    1000
);


// Preset buttons
presetButtons.forEach(button => {
    button.addEventListener("click", () => {
        setSpeed(button.dataset.speed);
    });
});

// Apply custom input
applyBtn.addEventListener("click", () => {
    setSpeed(speedInput.value);
});

speedInput.addEventListener("keydown", event => {
    if (event.key === "Enter") {
        setSpeed(speedInput.value);
    }
});

// Slider: update the input while dragging.
// Apply the selected value when the user releases it.
speedSlider.addEventListener("input", () => {
    // An actual value change (pointer drag, track click or keyboard):
    // protect it from polling and invalidate in-flight status requests.
    isSliderInteracting = true;
    speedGeneration++;

    speedInput.value = Number(speedSlider.value).toFixed(2);
});

function endSliderInteraction() {
    isSliderInteracting = false;
}

speedSlider.addEventListener("change", () => {
    endSliderInteraction();
    setSpeed(speedSlider.value);
});

speedSlider.addEventListener("blur", endSliderInteraction);
document.addEventListener("pointerup", endSliderInteraction);
document.addEventListener("pointercancel", endSliderInteraction);

// Increase and decrease
increaseBtn.addEventListener("click", () => {
    setSpeed(Math.min(16, currentSpeed + Number(stepSelect.value)));
});

decreaseBtn.addEventListener("click", () => {
    setSpeed(Math.max(0.1, currentSpeed - Number(stepSelect.value)));
});

// Reset is an explicit 1x selection (it does not clear the tab speed).
resetBtn.addEventListener("click", () => {
    setSpeed(1);
});

// Stop using the tab's speed: website speed if saved, otherwise native.
clearTabBtn.addEventListener("click", async () => {
    // Videos change speed, so replies already in flight are out of date.
    speedGeneration++;

    try {
        const response = await sendMessage({ action: "CLEAR_TAB_SPEED" });

        if (!response?.success) {
            throw new Error("Could not clear the tab speed.");
        }

        await refreshStatus();
    } catch (error) {
        updateStatus("Could not clear tab speed", "#ef4444");
    }
});

// Save the speed currently shown as this website's speed.
saveSiteBtn.addEventListener("click", async () => {
    try {
        const response = await sendMessage({
            action: "SAVE_SITE_SPEED",
            speed: currentSpeed
        });

        if (!response?.success) {
            throw new Error("Could not save the website speed.");
        }

        await refreshStatus();
        updateStatus("Saved for this site", "#22c55e");
    } catch (error) {
        updateStatus("Could not save site speed", "#ef4444");
    }
});

clearSiteBtn.addEventListener("click", async () => {
    try {
        const response = await sendMessage({ action: "CLEAR_SITE_SPEED" });

        if (!response?.success) {
            throw new Error("Could not remove the website speed.");
        }

        // Frames learn about the change through storage; the next poll shows it.
        await refreshStatus();
    } catch (error) {
        updateStatus("Could not remove site speed", "#ef4444");
    }
});

// Initialize popup
async function initialize() {
    const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true
    });

    if (!tab?.id) {
        updateStatus("No active tab", "#ef4444");
        return;
    }

    currentTabId = tab.id;
    speedInput.value = "1.00";

    let overlayEnabled = true;

    try {
        const settings = await chrome.storage.local.get({
            floatingOverlayEnabled: true
        });

        overlayEnabled = settings.floatingOverlayEnabled;
    } catch (error) {
        // Storage unavailable: keep the default so status polling still starts.
    }

    updateOverlayToggle(overlayEnabled);
    await refreshStatus();

    // Keep the displayed speed synchronized while popup is open.
    setInterval(() => {
        if (document.activeElement !== speedInput) {
            refreshStatus();
        }
    }, 700);
}

initialize();
