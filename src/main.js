import { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } from '@companion-module/base'
import { UnicoApi, STATUS_STANDBY, REGION_PGM } from './api.js'

const DEFAULT_POLL_SECONDS = 5
const RECONNECT_MS = 10000

class NovastarVxProInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.presets = []
		this.screens = []
		this.ftbState = false
		this.freezeState = false
		this.standbyState = false
		this.activePresetGuid = null
		this.activePresetGuids = new Set()
		this.brightnessPercent = null
		this.screenState = new Map() // guid -> { ftb, freeze } as last read from the device
		this.presetSignature = ''
		this.pollTimer = null
		this.reconnectTimer = null
		this.pollBusy = false
		this.lostConnection = false
	}

	async init(config) {
		this.config = config
		this.updateStatus(InstanceStatus.Connecting)
		await this.connect()
	}

	async destroy() {
		if (this.pollTimer) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = null
		}
	}

	async configUpdated(config) {
		this.config = config
		await this.destroy()
		await this.connect()
	}

	async connect() {
		if (!this.config?.host) {
			this.updateStatus(InstanceStatus.BadConfig, 'Host not set')
			return
		}
		this.api = new UnicoApi(this.config.host, this.config.port || 19999, this)

		try {
			// Resolve SN from device-list (unauth) unless overridden in config.
			const devices = await this.api.deviceList()
			let device = devices.find((d) => d.ip === this.config.host)
			if (!device && devices.length === 1) device = devices[0]

			this.deviceSn = this.config.sn?.trim() || device?.SN
			this.deviceName = device?.deviceName || ''
			if (!this.deviceSn) {
				this.updateStatus(InstanceStatus.BadConfig, 'SN not set and not in device-list')
				return
			}

			// Login for authenticated GETs (preset list, etc.).
			await this.login()

			this.log('info', `Ready. ${this.deviceName ? `Device: ${this.deviceName} ` : ''}SN=${this.deviceSn}`)
			this.updateStatus(InstanceStatus.Ok)

			this.setVariableDefinitions([
				{ variableId: 'device_name', name: 'Device name' },
				{ variableId: 'device_sn', name: 'Device serial' },
				{ variableId: 'preset_count', name: 'Preset count' },
				{ variableId: 'screen_count', name: 'Screen count' },
				{ variableId: 'ftb_state', name: 'FTB state (on/off)' },
				{ variableId: 'freeze_state', name: 'Freeze state (on/off)' },
				{ variableId: 'standby_state', name: 'Standby state (on/off)' },
				{ variableId: 'active_preset', name: 'Active preset name' },
				{ variableId: 'brightness', name: 'Brightness % (read from the device)' },
			])
			this.setVariableValues({
				device_name: this.deviceName,
				device_sn: this.deviceSn,
				ftb_state: 'off',
				freeze_state: 'off',
				standby_state: 'off',
				active_preset: '',
				brightness: '',
			})

			await this.refreshScreens()
			await this.refreshPresets()
			await this.poll()
			this.startPolling()
		} catch (e) {
			this.log('error', `Connect failed: ${e.message}`)
			this.updateStatus(InstanceStatus.ConnectionFailure, e.message)
			this.scheduleReconnect()
		}
	}

	// Retry a failed connect (device off, network down) every RECONNECT_MS.
	scheduleReconnect() {
		if (this.reconnectTimer) return
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null
			this.connect()
		}, RECONNECT_MS)
	}

	async login() {
		await this.api.login(this.config.username || 'admin', this.config.password || 'MTIzNDU2')
	}

	// Run an authenticated call; if it fails (expired token, device rebooted),
	// log in again once and retry.
	async withLogin(fn) {
		try {
			return await fn()
		} catch (e) {
			this.log('debug', `${e.message} - logging in again`)
			await this.login()
			return await fn()
		}
	}

	startPolling() {
		const seconds = Math.max(1, Number(this.config.poll_interval) || DEFAULT_POLL_SECONDS)
		this.pollTimer = setInterval(() => this.poll(), seconds * 1000)
	}

	// Read-only state poll: standby (node/detail), FTB / freeze / brightness
	// (screen/list-detail) and the preset on PGM (preset list, currentRegion).
	async poll() {
		if (this.pollBusy) return
		this.pollBusy = true
		try {
			const [detail, screens, presets] = await this.withLogin(() =>
				Promise.all([this.api.nodeDetail(), this.api.screenDetails(), this.api.listPresets()]),
			)
			this.setStandbyState(detail.status === STATUS_STANDBY)
			this.applyScreenDetails(screens)
			this.applyPresets(presets)
			if (this.lostConnection) {
				this.lostConnection = false
				this.log('info', 'Connection restored')
				this.updateStatus(InstanceStatus.Ok)
			}
		} catch (e) {
			if (!this.lostConnection) {
				this.lostConnection = true
				this.log('warn', `State poll failed: ${e.message}`)
				this.updateStatus(InstanceStatus.ConnectionFailure, e.message)
			}
		} finally {
			this.pollBusy = false
		}
	}

	async refreshPresets() {
		const list = await this.withLogin(() => this.api.listPresets())
		this.applyPresets(list, true)
	}

	applyPresets(list, force = false) {
		const signature = list.map((p) => `${p.guid}:${p.serial}:${p.name}`).join('|')
		if (force || signature !== this.presetSignature) {
			this.presetSignature = signature
			this.presets = list
			this.setVariableValues({ preset_count: list.length })
			this.log('debug', `Loaded ${list.length} preset(s)`)
			this.registerActions()
			this.registerFeedbacks()
			this.registerPresets()
		}
		// currentRegion is a bit mask (PGM = 2, PVW = 4); the preset on PGM is the live one.
		const active = list.filter((p) => (Number(p.currentRegion) & REGION_PGM) !== 0)
		this.activePresetGuids = new Set(active.map((p) => p.guid))
		this.activePresetGuid = active[0]?.guid ?? null
		this.setVariableValues({ active_preset: active.map((p) => p.name || p.guid).join(', ') })
		this.checkFeedbacks('preset_active')
	}

	applyScreenDetails(list) {
		for (const s of list) {
			this.screenState.set(s.guid, { ftb: s.ftb?.enable === 1, freeze: s.freeze === 1 })
		}
		this.updateScreenFlags()
		const scaled = list.find((s) => s.adjustment?.brightness?.ratioScale > 0)
		if (scaled) {
			const { ratio, ratioScale } = scaled.adjustment.brightness
			this.brightnessPercent = Math.round((ratio * 100) / ratioScale)
			this.setVariableValues({ brightness: String(this.brightnessPercent) })
		}
		// A screen was added on the device: reload the screen list for the dropdowns.
		const known = new Set(this.screens.map((s) => s.guid))
		if (list.some((s) => !known.has(s.guid))) {
			this.refreshScreens().then(() => {
				this.registerActions()
				this.registerFeedbacks()
			})
		}
	}

	// Recompute the "any screen" FTB / freeze flags and refresh feedbacks.
	updateScreenFlags() {
		const states = [...this.screenState.values()]
		this.ftbState = states.some((s) => s.ftb)
		this.freezeState = states.some((s) => s.freeze)
		this.setVariableValues({
			ftb_state: this.ftbState ? 'on' : 'off',
			freeze_state: this.freezeState ? 'on' : 'off',
		})
		this.checkFeedbacks('ftb_active', 'freeze_active')
	}

	// True when the flag (ftb | freeze) is on for the selected screen, or for any screen with "*".
	screenFlag(key, selection) {
		if (!selection || selection === '*') return [...this.screenState.values()].some((s) => s[key])
		return this.screenState.get(selection)?.[key] === true
	}

	setScreenFlag(key, guids, enable) {
		for (const guid of guids) {
			this.screenState.set(guid, { ...(this.screenState.get(guid) ?? { ftb: false, freeze: false }), [key]: enable })
		}
		this.updateScreenFlags()
	}

	setStandbyState(enable) {
		this.standbyState = enable
		this.setVariableValues({ standby_state: enable ? 'on' : 'off' })
		this.checkFeedbacks('standby_active')
	}

	async refreshScreens() {
		try {
			this.screens = await this.api.listScreens()
			this.setVariableValues({ screen_count: this.screens.length })
			this.log('debug', `Loaded ${this.screens.length} screen(s): ${this.screens.map((s) => s.name).join(', ')}`)
		} catch (e) {
			this.log('warn', `refreshScreens: ${e.message}`)
		}
	}

	screenChoices() {
		if (!this.screens.length) return [{ id: '', label: '(no screens found)' }]
		return [
			{ id: '*', label: 'All screens' },
			...this.screens.map((s) => ({ id: s.guid, label: s.name || s.guid })),
		]
	}

	resolveScreenGuids(selection) {
		if (!selection || selection === '*') return this.screens.map((s) => s.guid)
		return [selection]
	}

	screenFeedbackOption() {
		const choices = this.screenChoices()
		if (choices[0]?.id === '*') choices[0] = { id: '*', label: 'Any screen' }
		return { id: 'screen', type: 'dropdown', label: 'Screen', default: '*', choices, allowCustom: true }
	}

	presetChoices() {
		if (!this.presets.length) return [{ id: '', label: '(no presets — create one on the device)' }]
		return this.presets.map((p) => ({
			id: p.guid,
			label: `${p.serial ?? '?'}: ${p.name || '(unnamed)'}`,
		}))
	}

	registerActions() {
		this.setActionDefinitions({
			recall_preset: {
				name: 'Recall preset',
				options: [
					{
						id: 'preset',
						type: 'dropdown',
						label: 'Preset',
						choices: this.presetChoices(),
						default: this.presets[0]?.guid ?? '',
						allowCustom: true,
					},
				],
				callback: async (action) => {
					const guid = action.options.preset
					const known = this.presets.find((p) => p.guid === guid)
					const preset = known ?? { guid }
					try {
						await this.withLogin(() => this.api.applyPreset(this.deviceSn, preset))
						this.log('info', `Recalled preset ${known?.name || guid}`)
						// Show it right away; the next poll confirms it from the device.
						this.activePresetGuid = guid
						this.activePresetGuids = new Set([guid])
						this.setVariableValues({ active_preset: known?.name || guid })
						this.checkFeedbacks('preset_active')
					} catch (e) {
						this.log('error', `Recall failed: ${e.message}`)
					}
				},
			},
			refresh_presets: {
				name: 'Refresh preset list',
				options: [],
				callback: async () => {
					try { await this.refreshPresets() } catch (e) { this.log('warn', String(e)) }
				},
			},
			freeze: {
				name: 'Freeze',
				options: [
					{
						id: 'mode',
						type: 'dropdown',
						label: 'Mode',
						default: 'toggle',
						choices: [
							{ id: 'on', label: 'On' },
							{ id: 'off', label: 'Off' },
							{ id: 'toggle', label: 'Toggle' },
						],
					},
					{
						id: 'screen',
						type: 'dropdown',
						label: 'Screen',
						default: '*',
						choices: this.screenChoices(),
						allowCustom: true,
					},
				],
				callback: async (action) => {
					const guids = this.resolveScreenGuids(action.options.screen)
					if (!guids.length) { this.log('warn', 'Freeze: no screens'); return }
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !this.screenFlag('freeze', action.options.screen)
					try {
						await this.api.freeze(guids, enable)
						this.setScreenFlag('freeze', guids, enable)
						this.log('info', `Freeze ${enable ? 'ON' : 'OFF'} on ${guids.length} screen(s)`)
					} catch (e) {
						this.log('error', `Freeze failed: ${e.message}`)
					}
				},
			},
			set_brightness: {
				name: 'Set brightness',
				options: [
					{
						id: 'percent',
						type: 'number',
						label: 'Brightness (%)',
						default: 50,
						min: 0,
						max: 100,
						step: 1,
					},
					{
						id: 'screen',
						type: 'dropdown',
						label: 'Screen',
						default: '*',
						choices: this.screenChoices(),
						allowCustom: true,
					},
				],
				callback: async (action) => {
					const guids = this.resolveScreenGuids(action.options.screen)
					if (!guids.length) { this.log('warn', 'Brightness: no screens'); return }
					const percent = Number(action.options.percent)
					try {
						await this.api.setBrightness(guids, percent)
						this.brightnessPercent = percent
						this.setVariableValues({ brightness: String(percent) })
						this.log('info', `Brightness ${percent}% on ${guids.length} screen(s)`)
					} catch (e) {
						this.log('error', `Brightness failed: ${e.message}`)
					}
				},
			},
			standby: {
				name: 'Standby',
				description: 'Puts the whole device in or out of standby mode (output goes black while in standby).',
				options: [
					{
						id: 'mode',
						type: 'dropdown',
						label: 'Mode',
						default: 'toggle',
						choices: [
							{ id: 'on', label: 'On' },
							{ id: 'off', label: 'Off' },
							{ id: 'toggle', label: 'Toggle' },
						],
					},
				],
				callback: async (action) => {
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !this.standbyState
					try {
						await this.withLogin(() => this.api.standby(enable))
					} catch (e) {
						this.log('error', `Standby failed: ${e.message}`)
						return
					}
					this.setStandbyState(enable)
					this.log('info', `Standby ${enable ? 'ON' : 'OFF'}`)
				},
			},
			ftb: {
				name: 'FTB (Fade to Black)',
				options: [
					{
						id: 'mode',
						type: 'dropdown',
						label: 'Mode',
						default: 'toggle',
						choices: [
							{ id: 'on', label: 'On' },
							{ id: 'off', label: 'Off' },
							{ id: 'toggle', label: 'Toggle' },
						],
					},
					{
						id: 'screen',
						type: 'dropdown',
						label: 'Screen',
						default: '*',
						choices: this.screenChoices(),
						allowCustom: true,
						tooltip: 'Pick a screen or "All screens". You may also type a screen GUID.',
					},
					{
						id: 'time',
						type: 'number',
						label: 'Fade time (ms)',
						default: 700,
						min: 0,
						max: 10000,
					},
				],
				callback: async (action) => {
					const guids = this.resolveScreenGuids(action.options.screen)
					if (!guids.length) { this.log('warn', 'FTB: no screens'); return }
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !this.screenFlag('ftb', action.options.screen)
					try {
						await this.api.ftb(guids, enable, Number(action.options.time) || 700)
						this.setScreenFlag('ftb', guids, enable)
						this.log('info', `FTB ${enable ? 'ON' : 'OFF'} on ${guids.length} screen(s)`)
					} catch (e) {
						this.log('error', `FTB failed: ${e.message}`)
					}
				},
			},
		})
	}

	registerFeedbacks() {
		this.setFeedbackDefinitions({
			ftb_active: {
				name: 'FTB is active',
				type: 'boolean',
				description: 'True when FTB is on for the screen (or for any screen), as read from the device',
				defaultStyle: { bgcolor: combineRgb(200, 0, 0), color: combineRgb(255, 255, 255) },
				options: [this.screenFeedbackOption()],
				callback: (feedback) => this.screenFlag('ftb', feedback.options.screen),
			},
			freeze_active: {
				name: 'Freeze is active',
				type: 'boolean',
				description: 'True when Freeze is on for the screen (or for any screen), as read from the device',
				defaultStyle: { bgcolor: combineRgb(0, 120, 200), color: combineRgb(255, 255, 255) },
				options: [this.screenFeedbackOption()],
				callback: (feedback) => this.screenFlag('freeze', feedback.options.screen),
			},
			standby_active: {
				name: 'Standby is active',
				type: 'boolean',
				description: 'True when the device is in standby mode (read from the device on every poll, and updated after each Standby action)',
				defaultStyle: { bgcolor: combineRgb(200, 120, 0), color: combineRgb(255, 255, 255) },
				options: [],
				callback: () => this.standbyState === true,
			},
			preset_active: {
				name: 'Preset is active',
				type: 'boolean',
				description: 'True when the preset is on program (read from the device), or was just recalled from Companion',
				defaultStyle: { bgcolor: combineRgb(0, 160, 60), color: combineRgb(255, 255, 255) },
				options: [
					{
						id: 'preset',
						type: 'dropdown',
						label: 'Preset',
						choices: this.presetChoices(),
						default: this.presets[0]?.guid ?? '',
						allowCustom: true,
					},
				],
				callback: (feedback) => this.activePresetGuids.has(feedback.options.preset),
			},
		})
	}

	registerPresets() {
		const presets = {}
		for (const p of this.presets) {
			const key = `preset_${p.serial}_${p.guid.substring(0, 8)}`
			presets[key] = {
				type: 'button',
				category: 'Presets',
				name: p.name || `Preset ${p.serial}`,
				style: {
					text: p.name || `Preset ${p.serial}`,
					size: 'auto',
					color: 0xffffff,
					bgcolor: 0x1e5090,
				},
				steps: [{ down: [{ actionId: 'recall_preset', options: { preset: p.guid } }], up: [] }],
				feedbacks: [{ feedbackId: 'preset_active', options: { preset: p.guid } }],
			}
		}
		presets['ftb_toggle_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB Toggle (all screens)',
			style: { text: 'FTB', size: 'auto', color: 0xffffff, bgcolor: 0x000000 },
			steps: [{ down: [{ actionId: 'ftb', options: { mode: 'toggle', screen: '*', time: 700 } }], up: [] }],
			feedbacks: [{ feedbackId: 'ftb_active', options: {} }],
		}
		presets['ftb_on_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB On (all screens)',
			style: { text: 'FTB\\nON', size: 'auto', color: 0xffffff, bgcolor: 0x000000 },
			steps: [{ down: [{ actionId: 'ftb', options: { mode: 'on', screen: '*', time: 700 } }], up: [] }],
			feedbacks: [],
		}
		presets['ftb_off_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB Off (all screens)',
			style: { text: 'FTB\\nOFF', size: 'auto', color: 0xffffff, bgcolor: 0x404040 },
			steps: [{ down: [{ actionId: 'ftb', options: { mode: 'off', screen: '*', time: 700 } }], up: [] }],
			feedbacks: [],
		}
		presets['freeze_toggle_all'] = {
			type: 'button',
			category: 'Freeze',
			name: 'Freeze Toggle (all screens)',
			style: { text: 'FREEZE', size: 'auto', color: 0xffffff, bgcolor: 0x005570 },
			steps: [{ down: [{ actionId: 'freeze', options: { mode: 'toggle', screen: '*' } }], up: [] }],
			feedbacks: [{ feedbackId: 'freeze_active', options: {} }],
		}
		presets['standby_toggle'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby Toggle',
			style: { text: 'STANDBY', size: 'auto', color: 0xffffff, bgcolor: 0x402000 },
			steps: [{ down: [{ actionId: 'standby', options: { mode: 'toggle' } }], up: [] }],
			feedbacks: [{ feedbackId: 'standby_active', options: {} }],
		}
		presets['standby_on'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby On',
			style: { text: 'STANDBY\\nON', size: 'auto', color: 0xffffff, bgcolor: 0x402000 },
			steps: [{ down: [{ actionId: 'standby', options: { mode: 'on' } }], up: [] }],
			feedbacks: [{ feedbackId: 'standby_active', options: {} }],
		}
		presets['standby_off'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby Off',
			style: { text: 'STANDBY\\nOFF', size: 'auto', color: 0xffffff, bgcolor: 0x404040 },
			steps: [{ down: [{ actionId: 'standby', options: { mode: 'off' } }], up: [] }],
			feedbacks: [],
		}
		for (const percent of [25, 50, 75, 100]) {
			presets[`brightness_${percent}`] = {
				type: 'button',
				category: 'Brightness',
				name: `Brightness ${percent}%`,
				style: { text: `${percent}%`, size: 'auto', color: 0xffffff, bgcolor: 0x555555 },
				steps: [{ down: [{ actionId: 'set_brightness', options: { percent, screen: '*' } }], up: [] }],
				feedbacks: [],
			}
		}
		this.setPresetDefinitions(presets)
	}

	getConfigFields() {
		return [
			{
				type: 'static-text',
				id: 'info',
				width: 12,
				label: 'Novastar VX Pro',
				value:
					'Controls VX Pro-series processors (VX400/600/1000/2000 Pro) running the Unico web UI at port 19999. Preset list is fetched automatically after login.',
			},
			{
				type: 'textinput',
				id: 'host',
				label: 'Device IP',
				width: 8,
				regex: Regex.IP,
				default: '',
			},
			{
				type: 'number',
				id: 'port',
				label: 'Unico port',
				width: 4,
				default: 19999,
				min: 1,
				max: 65535,
			},
			{
				type: 'textinput',
				id: 'username',
				label: 'Username',
				width: 6,
				default: 'admin',
			},
			{
				type: 'textinput',
				id: 'password',
				label: 'Password (base64)',
				width: 6,
				default: 'MTIzNDU2',
				tooltip: 'Base64-encoded password. Default MTIzNDU2 = "123456".',
			},
			{
				type: 'number',
				id: 'poll_interval',
				label: 'State poll interval (seconds)',
				width: 6,
				default: DEFAULT_POLL_SECONDS,
				min: 1,
				max: 300,
				tooltip: 'How often FTB, freeze, standby, brightness and the active preset are read from the device.',
			},
			{
				type: 'textinput',
				id: 'sn',
				label: 'Device SN (optional — auto-resolved if blank)',
				width: 12,
				default: '',
			},
		]
	}
}

runEntrypoint(NovastarVxProInstance, [])
