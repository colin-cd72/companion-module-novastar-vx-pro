import { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } from '@companion-module/base'
import {
	UnicoApi,
	STATUS_STANDBY,
	REGION_PGM,
	REGION_PVW,
	LAYER_TYPE_NORMAL,
	SOURCE_TYPE_INPUT,
	isVideoInput,
	deviceHttpPort,
} from './api.js'
import { upgradeScripts } from './upgrades.js'

const DEFAULT_POLL_SECONDS = 5
const RECONNECT_MS = 10000
// Device option value meaning "this connection's default device".
const DEFAULT_DEVICE = ''

// Per-device state. One entry per processor in the Unico device-list.
function newDevice(sn, name, ip, api) {
	return {
		sn,
		name,
		ip,
		api,
		presets: [],
		layers: [], // normal layers (PGM and PVW) from layers/list-detail
		inputs: [], // video input interfaces
		screenState: new Map(), // guid -> { ftb, freeze } as last read from the device
		screenInfo: new Map(), // guid -> { screenId, name } from screen/list-detail
		layerState: new Map(), // layerId -> { enable, sourceType, sourceId }
		standby: false,
		activePresetGuids: new Set(),
		brightness: null,
		presetSignature: '',
		layerSignature: '',
		lost: false,
	}
}

// Dropdown values for layers and inputs are "<sn>:<id>" when the connection
// sees more than one device, and a plain id otherwise. Returns { sn, id }.
function parseRef(value) {
	const text = String(value ?? '')
	const i = text.lastIndexOf(':')
	if (i < 0) return { sn: null, id: Number(text) }
	return { sn: text.slice(0, i), id: Number(text.slice(i + 1)) }
}

class NovastarVxProInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.devices = new Map() // sn -> device state
		this.defaultSn = null
		this.screens = [] // ucenter normal-screen list (all devices)
		this.pollTimer = null
		this.reconnectTimer = null
		this.pollBusy = false
		this.statusKey = ''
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

	get defaultDevice() {
		return this.devices.get(this.defaultSn)
	}

	get multiDevice() {
		return this.devices.size > 1
	}

	async connect() {
		if (!this.config?.host) {
			this.updateStatus(InstanceStatus.BadConfig, 'Host not set')
			return
		}
		const host = this.config.host
		const port = this.config.port || 19999
		// Shared client for the /ucenter calls that don't need a device (FTB, freeze, brightness, screens).
		this.api = new UnicoApi(host, port, this)
		this.statusKey = ''

		try {
			// Every processor the Unico server knows about (unauthenticated).
			const list = await this.api.deviceList()
			this.devices = new Map()
			for (const d of list) {
				if (!d.SN) continue
				const api = new UnicoApi(host, port, this, { ip: d.ip, port: deviceHttpPort(d) })
				this.devices.set(d.SN, newDevice(d.SN, d.deviceName || '', d.ip, api))
			}
			// Default device: the configured SN, else the one at the configured IP, else the first.
			const configSn = this.config.sn?.trim()
			if (configSn && !this.devices.has(configSn)) {
				this.devices.set(configSn, newDevice(configSn, '', host, new UnicoApi(host, port, this)))
			}
			const atHost = [...this.devices.values()].find((d) => d.ip === host)
			this.defaultSn = configSn || atHost?.sn || this.devices.keys().next().value || null
			if (!this.defaultSn) {
				this.updateStatus(InstanceStatus.BadConfig, 'SN not set and not in device-list')
				return
			}

			// Log in to every device; only the default device has to succeed.
			const logins = await Promise.allSettled([...this.devices.values()].map((dev) => this.login(dev)))
			logins.forEach((r, i) => {
				const dev = [...this.devices.values()][i]
				if (r.status === 'rejected') {
					if (dev.sn === this.defaultSn) throw r.reason
					dev.lost = true
					this.log('warn', `Login to ${this.deviceLabel(dev)} failed: ${r.reason?.message}`)
				}
			})

			const def = this.defaultDevice
			this.log(
				'info',
				`Ready. ${this.devices.size} device(s); default ${def.name ? `${def.name} ` : ''}SN=${def.sn}`,
			)
			this.updateStatus(InstanceStatus.Ok)

			this.defineVariables()
			for (const dev of this.devices.values()) {
				this.setDeviceVariables(dev, {
					device_name: dev.name,
					device_sn: dev.sn,
					ftb_state: 'off',
					freeze_state: 'off',
					standby_state: 'off',
					active_preset: '',
					brightness: '',
				})
			}

			await this.refreshScreens()
			for (const dev of this.devices.values()) {
				if (dev.lost) continue
				await this.refreshInputs(dev)
				try {
					await this.refreshPresets(dev)
				} catch (e) {
					if (dev.sn === this.defaultSn) throw e
					this.log('warn', `${this.deviceLabel(dev)}: ${e.message}`)
				}
			}
			this.registerAll()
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

	deviceLabel(dev) {
		return dev.name || dev.sn
	}

	async login(dev) {
		await dev.api.login(this.config.username || 'admin', this.config.password || 'MTIzNDU2')
	}

	// Run an authenticated call on a device; if it fails (expired token, device
	// rebooted), log in to that device again once and retry.
	async withLogin(dev, fn) {
		try {
			return await fn()
		} catch (e) {
			this.log('debug', `${this.deviceLabel(dev)}: ${e.message} - logging in again`)
			await this.login(dev)
			return await fn()
		}
	}

	startPolling() {
		const seconds = Math.max(1, Number(this.config.poll_interval) || DEFAULT_POLL_SECONDS)
		this.pollTimer = setInterval(() => this.poll(), seconds * 1000)
	}

	// Read-only state poll of every device, in parallel.
	async poll() {
		if (this.pollBusy) return
		this.pollBusy = true
		try {
			await Promise.all([...this.devices.values()].map((dev) => this.pollDevice(dev)))
			this.updateConnectionStatus()
		} finally {
			this.pollBusy = false
		}
	}

	// Standby (node/detail), FTB / freeze / brightness (screen/list-detail), the
	// preset on PGM (preset list, currentRegion) and layer on/off + source (layers/list-detail).
	async pollDevice(dev) {
		try {
			const [detail, screens, presets, layers] = await this.withLogin(dev, () =>
				Promise.all([
					dev.api.nodeDetail(),
					dev.api.screenDetails(),
					dev.api.listPresets(),
					dev.api.listLayers(),
				]),
			)
			this.setStandbyState(dev, detail.status === STATUS_STANDBY)
			this.applyScreenDetails(dev, screens)
			this.applyPresets(dev, presets)
			this.applyLayers(dev, layers)
			if (dev.lost) {
				dev.lost = false
				this.log('info', `${this.deviceLabel(dev)}: connection restored`)
				if (!dev.inputs.length) await this.refreshInputs(dev)
			}
		} catch (e) {
			if (!dev.lost) {
				dev.lost = true
				this.log('warn', `${this.deviceLabel(dev)}: state poll failed: ${e.message}`)
			}
		}
	}

	updateConnectionStatus() {
		const lost = [...this.devices.values()].filter((d) => d.lost)
		let status = InstanceStatus.Ok
		let message = null
		if (this.defaultDevice?.lost) {
			status = InstanceStatus.ConnectionFailure
			message = `${this.deviceLabel(this.defaultDevice)} unreachable`
		} else if (lost.length) {
			status = InstanceStatus.UnknownWarning
			message = `Unreachable: ${lost.map((d) => this.deviceLabel(d)).join(', ')}`
		}
		const key = `${status}|${message}`
		if (key !== this.statusKey) {
			this.statusKey = key
			this.updateStatus(status, message)
		}
	}

	defineVariables() {
		const perDevice = [
			{ id: 'device_name', name: 'Device name' },
			{ id: 'device_sn', name: 'Device serial' },
			{ id: 'preset_count', name: 'Preset count' },
			{ id: 'ftb_state', name: 'FTB state (on/off)' },
			{ id: 'freeze_state', name: 'Freeze state (on/off)' },
			{ id: 'standby_state', name: 'Standby state (on/off)' },
			{ id: 'active_preset', name: 'Active preset name' },
			{ id: 'brightness', name: 'Brightness % (read from the device)' },
		]
		const defs = [
			...perDevice.map((v) => ({ variableId: v.id, name: v.name })),
			{ variableId: 'screen_count', name: 'Screen count' },
		]
		if (this.multiDevice) {
			for (const dev of this.devices.values()) {
				for (const v of perDevice) {
					defs.push({ variableId: `${this.variablePrefix(dev)}${v.id}`, name: `${this.deviceLabel(dev)}: ${v.name}` })
				}
			}
		}
		this.setVariableDefinitions(defs)
	}

	variablePrefix(dev) {
		return `dev_${dev.sn.replace(/[^A-Za-z0-9]/g, '_')}_`
	}

	// Plain variables follow the default device; with several devices each one
	// also gets its own dev_<SN>_* copies.
	setDeviceVariables(dev, values) {
		const out = {}
		if (dev.sn === this.defaultSn) Object.assign(out, values)
		if (this.multiDevice) {
			const prefix = this.variablePrefix(dev)
			for (const [k, v] of Object.entries(values)) out[`${prefix}${k}`] = v
		}
		this.setVariableValues(out)
	}

	registerAll() {
		this.registerActions()
		this.registerFeedbacks()
		this.registerPresets()
	}

	async refreshPresets(dev) {
		const list = await this.withLogin(dev, () => dev.api.listPresets())
		this.applyPresets(dev, list, true)
	}

	applyPresets(dev, list, force = false) {
		const signature = list.map((p) => `${p.guid}:${p.serial}:${p.name}`).join('|')
		if (force || signature !== dev.presetSignature) {
			const changed = signature !== dev.presetSignature
			dev.presetSignature = signature
			dev.presets = list
			this.setDeviceVariables(dev, { preset_count: list.length })
			this.log('debug', `${this.deviceLabel(dev)}: loaded ${list.length} preset(s)`)
			if (changed) this.registerAll()
		}
		// currentRegion is a bit mask (PGM = 2, PVW = 4); the preset on PGM is the live one.
		const active = list.filter((p) => (Number(p.currentRegion) & REGION_PGM) !== 0)
		dev.activePresetGuids = new Set(active.map((p) => p.guid))
		this.setDeviceVariables(dev, { active_preset: active.map((p) => p.name || p.guid).join(', ') })
		this.checkFeedbacks('preset_active')
	}

	applyScreenDetails(dev, list) {
		for (const s of list) {
			dev.screenState.set(s.guid, { ftb: s.ftb?.enable === 1, freeze: s.freeze === 1 })
			dev.screenInfo.set(s.guid, { screenId: s.screenId, name: s.general?.name ?? '' })
		}
		this.updateScreenFlags(dev)
		const scaled = list.find((s) => s.adjustment?.brightness?.ratioScale > 0)
		if (scaled) {
			const { ratio, ratioScale } = scaled.adjustment.brightness
			dev.brightness = Math.round((ratio * 100) / ratioScale)
			this.setDeviceVariables(dev, { brightness: String(dev.brightness) })
		}
		// A screen was added on the device: reload the screen list for the dropdowns.
		const known = new Set(this.screens.map((s) => s.guid))
		if (list.some((s) => !known.has(s.guid))) {
			this.refreshScreens().then(() => this.registerAll())
		}
	}

	// Keep ordinary layers only (no MVR / background), PGM before PVW, in layer order.
	applyLayers(dev, list) {
		const layers = list
			.filter((l) => l.layerIdObj?.type === LAYER_TYPE_NORMAL)
			.sort(
				(a, b) =>
					String(a.layerIdObj.screenGuid).localeCompare(String(b.layerIdObj.screenGuid)) ||
					a.layerIdObj.sceneType - b.layerIdObj.sceneType ||
					a.layerIdObj.id - b.layerIdObj.id,
			)
		for (const l of layers) {
			dev.layerState.set(l.layerId, {
				enable: l.enable === 1,
				sourceType: l.source?.general?.sourceType,
				sourceId: l.source?.general?.sourceId,
			})
		}
		const signature = layers.map((l) => `${l.layerId}:${l.general?.name}:${l.layerIdObj.sceneType}`).join('|')
		if (signature !== dev.layerSignature) {
			dev.layerSignature = signature
			dev.layers = layers
			this.registerActions()
			this.registerFeedbacks()
		}
		this.checkFeedbacks('layer_enabled', 'layer_source')
	}

	async refreshInputs(dev) {
		try {
			const list = await this.withLogin(dev, () => dev.api.listInterfaces())
			dev.inputs = list.filter(isVideoInput)
			this.log('debug', `${this.deviceLabel(dev)}: loaded ${dev.inputs.length} input(s)`)
		} catch (e) {
			this.log('warn', `${this.deviceLabel(dev)}: refreshInputs: ${e.message}`)
		}
	}

	// Re-read the device list; reconnect if devices were added or removed.
	async refreshAll() {
		try {
			const list = await this.api.deviceList()
			const sns = list.map((d) => d.SN).filter(Boolean)
			const added = sns.some((sn) => !this.devices.has(sn))
			const removed = [...this.devices.keys()].some((sn) => sn !== this.config.sn?.trim() && !sns.includes(sn))
			if (added || removed) {
				this.log('info', 'Device list changed - reconnecting')
				await this.destroy()
				await this.connect()
				return
			}
		} catch (e) {
			this.log('warn', `refresh device list: ${e.message}`)
		}
		await this.refreshScreens()
		for (const dev of this.devices.values()) {
			await this.refreshInputs(dev)
			try {
				await this.refreshPresets(dev)
			} catch (e) {
				this.log('warn', `${this.deviceLabel(dev)}: ${e.message}`)
			}
		}
		this.registerAll()
	}

	// The device an action / feedback targets: its Device option, or the default device.
	deviceFor(options) {
		return this.devices.get(options?.device) ?? this.defaultDevice
	}

	// Look up a layer from a dropdown value. A "<sn>:<id>" value names its device;
	// a plain id is looked up on the chosen device first, then on the others.
	findLayer(value, options) {
		const ref = parseRef(value)
		if (!ref.id) return null
		const first = this.devices.get(ref.sn) ?? this.deviceFor(options)
		for (const dev of [first, ...this.devices.values()]) {
			if (dev?.layerState.has(ref.id)) return { dev, layerId: ref.id }
			if (ref.sn) break
		}
		return { dev: first, layerId: ref.id }
	}

	inputRef(value, dev) {
		const ref = parseRef(value)
		if (ref.sn && ref.sn !== dev.sn) return { id: ref.id, otherDevice: this.devices.get(ref.sn) ?? { sn: ref.sn } }
		return { id: ref.id }
	}

	// Find a preset by guid: on the chosen device first, then on the others.
	findPreset(guid, options) {
		const first = this.deviceFor(options)
		for (const dev of [first, ...this.devices.values()]) {
			const preset = dev?.presets.find((p) => p.guid === guid)
			if (preset) return { dev, preset }
		}
		return { dev: first, preset: null }
	}

	// The device a screen belongs to (ucenter normal-screen deviceList), else the default.
	screenDevice(guid) {
		for (const dev of this.devices.values()) {
			if (dev.screenState.has(guid)) return dev
		}
		const sn = this.screens.find((s) => s.guid === guid)?.deviceList?.[0]?.sn
		return this.devices.get(sn) ?? this.defaultDevice
	}

	screensOf(dev) {
		return this.screens.filter((s) => {
			const sns = (s.deviceList ?? []).map((d) => d.sn)
			return sns.length ? sns.includes(dev.sn) : dev.sn === this.defaultSn
		})
	}

	// Recompute a device's "any screen" FTB / freeze flags and refresh feedbacks.
	updateScreenFlags(dev) {
		const states = [...dev.screenState.values()]
		this.setDeviceVariables(dev, {
			ftb_state: states.some((s) => s.ftb) ? 'on' : 'off',
			freeze_state: states.some((s) => s.freeze) ? 'on' : 'off',
		})
		this.checkFeedbacks('ftb_active', 'freeze_active')
	}

	// True when the flag (ftb | freeze) is on for the selected screen, or for any
	// screen of the chosen device with "*".
	screenFlag(key, selection, options) {
		if (!selection || selection === '*') {
			return [...(this.deviceFor(options)?.screenState.values() ?? [])].some((s) => s[key])
		}
		return this.screenDevice(selection)?.screenState.get(selection)?.[key] === true
	}

	setScreenFlag(key, guids, enable) {
		const touched = new Set()
		for (const guid of guids) {
			const dev = this.screenDevice(guid)
			if (!dev) continue
			dev.screenState.set(guid, { ...(dev.screenState.get(guid) ?? { ftb: false, freeze: false }), [key]: enable })
			touched.add(dev)
		}
		for (const dev of touched) this.updateScreenFlags(dev)
	}

	setStandbyState(dev, enable) {
		dev.standby = enable
		this.setDeviceVariables(dev, { standby_state: enable ? 'on' : 'off' })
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

	// "[Device] " in front of labels when there is more than one device.
	prefix(dev) {
		return this.multiDevice && dev ? `[${this.deviceLabel(dev)}] ` : ''
	}

	deviceOption() {
		const def = this.defaultDevice
		return {
			id: 'device',
			type: 'dropdown',
			label: 'Device',
			default: DEFAULT_DEVICE,
			choices: [
				{ id: DEFAULT_DEVICE, label: `Default device${def ? ` (${this.deviceLabel(def)})` : ''}` },
				...[...this.devices.values()].map((d) => ({ id: d.sn, label: this.deviceLabel(d) })),
			],
			tooltip: 'Which processor to control. Screens, presets and layers picked below always go to the device they belong to.',
		}
	}

	screenName(s) {
		const id = s.deviceList?.[0]?.screenInfo?.screenId
		return s.name?.trim() || (id ? `Screen ${id}` : s.guid)
	}

	screenLabel(s) {
		return `${this.prefix(this.devices.get(s.deviceList?.[0]?.sn))}${this.screenName(s)}`
	}

	screenChoices() {
		if (!this.screens.length) return [{ id: '', label: '(no screens found)' }]
		return [
			{ id: '*', label: this.multiDevice ? 'All screens of the device' : 'All screens' },
			...this.screens.map((s) => ({ id: s.guid, label: this.screenLabel(s) })),
		]
	}

	// "*" = every screen of the chosen device.
	resolveScreenGuids(selection, options) {
		if (!selection || selection === '*') {
			const dev = this.deviceFor(options)
			return dev ? this.screensOf(dev).map((s) => s.guid) : []
		}
		return [selection]
	}

	screenFeedbackOption() {
		const choices = this.screenChoices()
		if (choices[0]?.id === '*') choices[0] = { id: '*', label: this.multiDevice ? 'Any screen of the device' : 'Any screen' }
		return { id: 'screen', type: 'dropdown', label: 'Screen', default: '*', choices, allowCustom: true }
	}

	allPresets() {
		return [...this.devices.values()].flatMap((dev) => dev.presets.map((p) => ({ dev, p })))
	}

	presetChoices() {
		const all = this.allPresets()
		if (!all.length) return [{ id: '', label: '(no presets — create one on the device)' }]
		return all.map(({ dev, p }) => ({
			id: p.guid,
			label: `${this.prefix(dev)}${p.serial ?? '?'}: ${p.name || '(unnamed)'}`,
		}))
	}

	layerLabel(dev, l) {
		const screen = this.screens.find((s) => s.guid === l.layerIdObj.screenGuid)
		const screenName = screen ? this.screenName(screen) : dev.screenInfo.get(l.layerIdObj.screenGuid)?.name?.trim() || 'Screen'
		const layerName = l.general?.name?.trim() || `Layer ${l.layerIdObj.id + 1}`
		const region = l.layerIdObj.sceneType === REGION_PVW ? ' (PVW)' : ''
		return `${this.prefix(dev)}${screenName} / ${layerName}${region}`
	}

	refValue(dev, id) {
		return this.multiDevice ? `${dev.sn}:${id}` : id
	}

	layerChoices() {
		const all = [...this.devices.values()].flatMap((dev) => dev.layers.map((l) => ({ dev, l })))
		if (!all.length) return [{ id: '', label: '(no layers found)' }]
		return all.map(({ dev, l }) => ({ id: this.refValue(dev, l.layerId), label: this.layerLabel(dev, l) }))
	}

	inputChoices() {
		const all = [...this.devices.values()].flatMap((dev) => dev.inputs.map((i) => ({ dev, i })))
		if (!all.length) return [{ id: '', label: '(no inputs found)' }]
		return all.map(({ dev, i }) => ({
			id: this.refValue(dev, i.interfaceId),
			label: `${this.prefix(dev)}${i.general?.name?.trim() || `Input ${i.interfaceId}`}`,
		}))
	}

	layerOption() {
		const choices = this.layerChoices()
		return { id: 'layer', type: 'dropdown', label: 'Layer', choices, default: choices[0].id, allowCustom: true }
	}

	inputOption() {
		const choices = this.inputChoices()
		return { id: 'input', type: 'dropdown', label: 'Input', choices, default: choices[0].id, allowCustom: true }
	}

	registerActions() {
		const modeOption = {
			id: 'mode',
			type: 'dropdown',
			label: 'Mode',
			default: 'toggle',
			choices: [
				{ id: 'on', label: 'On' },
				{ id: 'off', label: 'Off' },
				{ id: 'toggle', label: 'Toggle' },
			],
		}
		const firstPreset = this.allPresets()[0]?.p.guid ?? ''
		this.setActionDefinitions({
			recall_preset: {
				name: 'Recall preset',
				options: [
					this.deviceOption(),
					{
						id: 'preset',
						type: 'dropdown',
						label: 'Preset',
						choices: this.presetChoices(),
						default: firstPreset,
						allowCustom: true,
					},
				],
				callback: async (action) => {
					const guid = action.options.preset
					const { dev, preset: known } = this.findPreset(guid, action.options)
					if (!dev) { this.log('warn', 'Recall preset: no device'); return }
					const preset = known ?? { guid }
					try {
						await this.withLogin(dev, () => dev.api.applyPreset(dev.sn, preset))
						this.log('info', `${this.deviceLabel(dev)}: recalled preset ${known?.name || guid}`)
						// Show it right away; the next poll confirms it from the device.
						dev.activePresetGuids = new Set([guid])
						this.setDeviceVariables(dev, { active_preset: known?.name || guid })
						this.checkFeedbacks('preset_active')
					} catch (e) {
						this.log('error', `Recall failed: ${e.message}`)
					}
				},
			},
			refresh_presets: {
				name: 'Refresh device, preset, screen and input lists',
				options: [],
				callback: async () => {
					await this.refreshAll()
				},
			},
			layer_enable: {
				name: 'Layer on/off',
				description: 'Opens or closes a layer, like the switch on the layer in the Unico web UI.',
				options: [this.deviceOption(), this.layerOption(), modeOption],
				callback: async (action) => {
					const target = this.findLayer(action.options.layer, action.options)
					if (!target?.dev) { this.log('warn', 'Layer on/off: no layer selected'); return }
					const { dev, layerId } = target
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !dev.layerState.get(layerId)?.enable
					try {
						await this.withLogin(dev, () => dev.api.layerSwitch(dev.sn, layerId, enable))
						dev.layerState.set(layerId, { ...dev.layerState.get(layerId), enable })
						this.checkFeedbacks('layer_enabled')
						this.log('info', `${this.deviceLabel(dev)}: layer ${layerId} ${enable ? 'ON' : 'OFF'}`)
					} catch (e) {
						this.log('error', `Layer on/off failed: ${e.message}`)
					}
				},
			},
			layer_source: {
				name: 'Layer source',
				description: 'Puts an input on a layer (the web UI\'s drag-a-source-onto-a-layer).',
				options: [this.deviceOption(), this.layerOption(), this.inputOption()],
				callback: async (action) => {
					const target = this.findLayer(action.options.layer, action.options)
					if (!target?.dev) { this.log('warn', 'Layer source: no layer selected'); return }
					const { dev, layerId } = target
					const input = this.inputRef(action.options.input, dev)
					if (!input.id) { this.log('warn', 'Layer source: no input selected'); return }
					if (input.otherDevice) {
						this.log('warn', `Layer source: the input belongs to ${this.deviceLabel(input.otherDevice)}, the layer to ${this.deviceLabel(dev)}`)
						return
					}
					try {
						await this.withLogin(dev, () => dev.api.layerSource(dev.sn, layerId, input.id))
						dev.layerState.set(layerId, { ...dev.layerState.get(layerId), sourceType: SOURCE_TYPE_INPUT, sourceId: input.id })
						this.checkFeedbacks('layer_source')
						this.log('info', `${this.deviceLabel(dev)}: layer ${layerId} source -> input ${input.id}`)
					} catch (e) {
						this.log('error', `Layer source failed: ${e.message}`)
					}
				},
			},
			take: {
				name: 'Take (preview to program)',
				description: 'Sends the preview (PVW) to program (PGM), like the TAKE button in the web UI. Only does something when the screen has a preview, i.e. PGM-edit mode is off.',
				options: [
					this.deviceOption(),
					{
						id: 'screen',
						type: 'dropdown',
						label: 'Screen',
						default: '*',
						choices: this.screenChoices(),
						allowCustom: true,
					},
					{
						id: 'effect',
						type: 'dropdown',
						label: 'Transition',
						default: 'fade',
						choices: [
							{ id: 'cut', label: 'Cut' },
							{ id: 'fade', label: 'Fade' },
						],
					},
					{
						id: 'time',
						type: 'number',
						label: 'Fade time (ms)',
						default: 500,
						min: 0,
						max: 10000,
						isVisible: (options) => options.effect === 'fade',
					},
				],
				callback: async (action) => {
					const guids = this.resolveScreenGuids(action.options.screen, action.options)
					if (!guids.length) { this.log('warn', 'Take: no screens'); return }
					const cut = action.options.effect === 'cut'
					const effect = { type: cut ? 0 : 1, time: cut ? 0 : Number(action.options.time) || 500 }
					// One request per device, with that device's proxy headers.
					const byDevice = new Map()
					for (const guid of guids) {
						const dev = this.screenDevice(guid)
						const info = dev?.screenInfo.get(guid)
						if (!byDevice.has(dev)) byDevice.set(dev, [])
						byDevice.get(dev).push({ screenId: info?.screenId, screenGuid: guid, screenName: info?.name ?? '' })
					}
					for (const [dev, targets] of byDevice) {
						if (!dev) continue
						try {
							await this.withLogin(dev, () => dev.api.take(targets, effect))
							this.log('info', `${this.deviceLabel(dev)}: take (${cut ? 'cut' : `fade ${effect.time} ms`}) on ${targets.length} screen(s)`)
						} catch (e) {
							this.log('error', `Take failed: ${e.message}`)
						}
					}
				},
			},
			freeze: {
				name: 'Freeze',
				options: [
					this.deviceOption(),
					modeOption,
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
					const guids = this.resolveScreenGuids(action.options.screen, action.options)
					if (!guids.length) { this.log('warn', 'Freeze: no screens'); return }
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !this.screenFlag('freeze', action.options.screen, action.options)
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
					this.deviceOption(),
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
					const guids = this.resolveScreenGuids(action.options.screen, action.options)
					if (!guids.length) { this.log('warn', 'Brightness: no screens'); return }
					const percent = Number(action.options.percent)
					try {
						await this.api.setBrightness(guids, percent)
						const devs = new Set(guids.map((g) => this.screenDevice(g)).filter(Boolean))
						for (const dev of devs) {
							dev.brightness = percent
							this.setDeviceVariables(dev, { brightness: String(percent) })
						}
						this.log('info', `Brightness ${percent}% on ${guids.length} screen(s)`)
					} catch (e) {
						this.log('error', `Brightness failed: ${e.message}`)
					}
				},
			},
			standby: {
				name: 'Standby',
				description: 'Puts the whole device in or out of standby mode (output goes black while in standby).',
				options: [this.deviceOption(), modeOption],
				callback: async (action) => {
					const dev = this.deviceFor(action.options)
					if (!dev) { this.log('warn', 'Standby: no device'); return }
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !dev.standby
					try {
						await this.withLogin(dev, () => dev.api.standby(enable))
					} catch (e) {
						this.log('error', `Standby failed: ${e.message}`)
						return
					}
					this.setStandbyState(dev, enable)
					this.log('info', `${this.deviceLabel(dev)}: standby ${enable ? 'ON' : 'OFF'}`)
				},
			},
			ftb: {
				name: 'FTB (Fade to Black)',
				options: [
					this.deviceOption(),
					modeOption,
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
					const guids = this.resolveScreenGuids(action.options.screen, action.options)
					if (!guids.length) { this.log('warn', 'FTB: no screens'); return }
					let enable
					if (action.options.mode === 'on') enable = true
					else if (action.options.mode === 'off') enable = false
					else enable = !this.screenFlag('ftb', action.options.screen, action.options)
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
		const firstPreset = this.allPresets()[0]?.p.guid ?? ''
		this.setFeedbackDefinitions({
			ftb_active: {
				name: 'FTB is active',
				type: 'boolean',
				description: 'True when FTB is on for the screen (or for any screen of the device), as read from the device',
				defaultStyle: { bgcolor: combineRgb(200, 0, 0), color: combineRgb(255, 255, 255) },
				options: [this.deviceOption(), this.screenFeedbackOption()],
				callback: (feedback) => this.screenFlag('ftb', feedback.options.screen, feedback.options),
			},
			freeze_active: {
				name: 'Freeze is active',
				type: 'boolean',
				description: 'True when Freeze is on for the screen (or for any screen of the device), as read from the device',
				defaultStyle: { bgcolor: combineRgb(0, 120, 200), color: combineRgb(255, 255, 255) },
				options: [this.deviceOption(), this.screenFeedbackOption()],
				callback: (feedback) => this.screenFlag('freeze', feedback.options.screen, feedback.options),
			},
			standby_active: {
				name: 'Standby is active',
				type: 'boolean',
				description: 'True when the device is in standby mode (read from the device on every poll, and updated after each Standby action)',
				defaultStyle: { bgcolor: combineRgb(200, 120, 0), color: combineRgb(255, 255, 255) },
				options: [this.deviceOption()],
				callback: (feedback) => this.deviceFor(feedback.options)?.standby === true,
			},
			layer_enabled: {
				name: 'Layer is on',
				type: 'boolean',
				description: 'True when the layer is open (read from the device)',
				defaultStyle: { bgcolor: combineRgb(0, 160, 60), color: combineRgb(255, 255, 255) },
				options: [this.deviceOption(), this.layerOption()],
				callback: (feedback) => {
					const target = this.findLayer(feedback.options.layer, feedback.options)
					return target?.dev?.layerState.get(target.layerId)?.enable === true
				},
			},
			layer_source: {
				name: 'Layer shows input',
				type: 'boolean',
				description: 'True when the layer\'s source is the selected input (read from the device)',
				defaultStyle: { bgcolor: combineRgb(160, 100, 0), color: combineRgb(255, 255, 255) },
				options: [this.deviceOption(), this.layerOption(), this.inputOption()],
				callback: (feedback) => {
					const target = this.findLayer(feedback.options.layer, feedback.options)
					if (!target?.dev) return false
					const input = this.inputRef(feedback.options.input, target.dev)
					const state = target.dev.layerState.get(target.layerId)
					return !input.otherDevice && state?.sourceType === SOURCE_TYPE_INPUT && state?.sourceId === input.id
				},
			},
			preset_active: {
				name: 'Preset is active',
				type: 'boolean',
				description: 'True when the preset is on program (read from the device), or was just recalled from Companion',
				defaultStyle: { bgcolor: combineRgb(0, 160, 60), color: combineRgb(255, 255, 255) },
				options: [
					this.deviceOption(),
					{
						id: 'preset',
						type: 'dropdown',
						label: 'Preset',
						choices: this.presetChoices(),
						default: firstPreset,
						allowCustom: true,
					},
				],
				callback: (feedback) => {
					const { dev } = this.findPreset(feedback.options.preset, feedback.options)
					return dev?.activePresetGuids.has(feedback.options.preset) === true
				},
			},
		})
	}

	registerPresets() {
		const presets = {}
		for (const { dev, p } of this.allPresets()) {
			const key = `preset_${this.multiDevice ? `${dev.sn}_` : ''}${p.serial}_${p.guid.substring(0, 8)}`
			const device = this.multiDevice ? dev.sn : DEFAULT_DEVICE
			presets[key] = {
				type: 'button',
				category: this.multiDevice ? `Presets - ${this.deviceLabel(dev)}` : 'Presets',
				name: p.name || `Preset ${p.serial}`,
				style: {
					text: p.name || `Preset ${p.serial}`,
					size: 'auto',
					color: 0xffffff,
					bgcolor: 0x1e5090,
				},
				steps: [{ down: [{ actionId: 'recall_preset', options: { device, preset: p.guid } }], up: [] }],
				feedbacks: [{ feedbackId: 'preset_active', options: { device, preset: p.guid } }],
			}
		}
		const all = { device: DEFAULT_DEVICE, screen: '*' }
		presets['ftb_toggle_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB Toggle (all screens)',
			style: { text: 'FTB', size: 'auto', color: 0xffffff, bgcolor: 0x000000 },
			steps: [{ down: [{ actionId: 'ftb', options: { ...all, mode: 'toggle', time: 700 } }], up: [] }],
			feedbacks: [{ feedbackId: 'ftb_active', options: { ...all } }],
		}
		presets['ftb_on_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB On (all screens)',
			style: { text: 'FTB\\nON', size: 'auto', color: 0xffffff, bgcolor: 0x000000 },
			steps: [{ down: [{ actionId: 'ftb', options: { ...all, mode: 'on', time: 700 } }], up: [] }],
			feedbacks: [],
		}
		presets['ftb_off_all'] = {
			type: 'button',
			category: 'FTB',
			name: 'FTB Off (all screens)',
			style: { text: 'FTB\\nOFF', size: 'auto', color: 0xffffff, bgcolor: 0x404040 },
			steps: [{ down: [{ actionId: 'ftb', options: { ...all, mode: 'off', time: 700 } }], up: [] }],
			feedbacks: [],
		}
		presets['freeze_toggle_all'] = {
			type: 'button',
			category: 'Freeze',
			name: 'Freeze Toggle (all screens)',
			style: { text: 'FREEZE', size: 'auto', color: 0xffffff, bgcolor: 0x005570 },
			steps: [{ down: [{ actionId: 'freeze', options: { ...all, mode: 'toggle' } }], up: [] }],
			feedbacks: [{ feedbackId: 'freeze_active', options: { ...all } }],
		}
		presets['take_cut'] = {
			type: 'button',
			category: 'Take',
			name: 'Take - Cut (all screens)',
			style: { text: 'CUT', size: 'auto', color: 0xffffff, bgcolor: 0x800000 },
			steps: [{ down: [{ actionId: 'take', options: { ...all, effect: 'cut', time: 0 } }], up: [] }],
			feedbacks: [],
		}
		presets['take_fade'] = {
			type: 'button',
			category: 'Take',
			name: 'Take - Fade (all screens)',
			style: { text: 'TAKE', size: 'auto', color: 0xffffff, bgcolor: 0x800000 },
			steps: [{ down: [{ actionId: 'take', options: { ...all, effect: 'fade', time: 500 } }], up: [] }],
			feedbacks: [],
		}
		const def = { device: DEFAULT_DEVICE }
		presets['standby_toggle'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby Toggle',
			style: { text: 'STANDBY', size: 'auto', color: 0xffffff, bgcolor: 0x402000 },
			steps: [{ down: [{ actionId: 'standby', options: { ...def, mode: 'toggle' } }], up: [] }],
			feedbacks: [{ feedbackId: 'standby_active', options: { ...def } }],
		}
		presets['standby_on'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby On',
			style: { text: 'STANDBY\\nON', size: 'auto', color: 0xffffff, bgcolor: 0x402000 },
			steps: [{ down: [{ actionId: 'standby', options: { ...def, mode: 'on' } }], up: [] }],
			feedbacks: [{ feedbackId: 'standby_active', options: { ...def } }],
		}
		presets['standby_off'] = {
			type: 'button',
			category: 'Standby',
			name: 'Standby Off',
			style: { text: 'STANDBY\\nOFF', size: 'auto', color: 0xffffff, bgcolor: 0x404040 },
			steps: [{ down: [{ actionId: 'standby', options: { ...def, mode: 'off' } }], up: [] }],
			feedbacks: [],
		}
		for (const percent of [25, 50, 75, 100]) {
			presets[`brightness_${percent}`] = {
				type: 'button',
				category: 'Brightness',
				name: `Brightness ${percent}%`,
				style: { text: `${percent}%`, size: 'auto', color: 0xffffff, bgcolor: 0x555555 },
				steps: [{ down: [{ actionId: 'set_brightness', options: { ...all, percent } }], up: [] }],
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
					'Controls VX Pro-series processors (VX400/600/1000/2000 Pro) running the Unico web UI at port 19999. Every processor in the Unico device list can be controlled; actions have a Device option. Preset, screen, layer and input lists are fetched automatically after login.',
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
				tooltip: 'Base64-encoded password. Default MTIzNDU2 = "123456". Used for every device.',
			},
			{
				type: 'number',
				id: 'poll_interval',
				label: 'State poll interval (seconds)',
				width: 6,
				default: DEFAULT_POLL_SECONDS,
				min: 1,
				max: 300,
				tooltip: 'How often FTB, freeze, standby, brightness, layers and the active preset are read from the devices.',
			},
			{
				type: 'textinput',
				id: 'sn',
				label: 'Default device SN (optional — the device at the IP above, or the first one, if blank)',
				width: 12,
				default: '',
			},
		]
	}
}

runEntrypoint(NovastarVxProInstance, upgradeScripts)
