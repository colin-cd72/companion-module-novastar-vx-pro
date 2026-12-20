// HTTP client for the Novastar Unico REST API (VX Pro series).
// The Unico controller at :19999 is a proxy in front of the device on port 8088.
// Most endpoints need proxy headers:  ip, port, protocol, clienttype  plus an
// authorization header carrying the JWT from POST /unico/v1/system/auth/login.
// Header names are lowercase (server appears case-sensitive).
import http from 'node:http';

// Device status value the Unico web UI treats as "in standby mode".
export const STATUS_STANDBY = 35

// Region bits used by preset.currentRegion and layer sceneType (web UI enum:
// PGM = 2, PVW = 4, PVW+PGM = 6).
export const REGION_PGM = 2
export const REGION_PVW = 4

// layerIdObj.type for an ordinary layer (8 = MVR, 512 = background).
export const LAYER_TYPE_NORMAL = 2
// source.general.sourceType for an input interface.
export const SOURCE_TYPE_INPUT = 2
// auxiliaryInfo.connectorInfo.interfaceType for a video input (connector type 55 = MOSAIC).
export const INTERFACE_TYPE_INPUT = 2
const CONNECTOR_TYPE_MOSAIC = 55

export function isVideoInput(iface) {
	const info = iface?.auxiliaryInfo?.connectorInfo
	return info?.interfaceType === INTERFACE_TYPE_INPUT && info?.type !== CONNECTOR_TYPE_MOSAIC
}

// HTTP port of a device-list entry (protocols[] linkType "http"), default 8088.
export function deviceHttpPort(device) {
	const http = (device?.protocols ?? []).find((p) => p.linkType === 'http')
	return Number(http?.port) || 8088
}

// One UnicoApi per device. `host`/`port` is the Unico server every request goes
// to; `device` ({ ip, port }) is the processor behind it that the proxy headers
// point at. A Unico server can list several processors in its device-list; each
// one needs its own proxy headers and its own login token.
export class UnicoApi {
	constructor(host, port = 19999, logger = console, device = {}) {
		this.host = host
		this.port = port
		this.log = logger
		this.token = null
		this.deviceIp = device.ip || host
		this.devicePort = device.port || 8088 // Unico proxies to the device on 8088
	}

	proxyHeaders() {
		return {
			ip: this.deviceIp,
			port: String(this.devicePort),
			protocol: 'http',
			clienttype: '0',
		}
	}

	request(method, path, body, extra = {}) {
		const bodyStr = body ? JSON.stringify(body) : ''
		return new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: this.host,
					port: this.port,
					path,
					method,
					timeout: 5000,
					headers: {
						'Content-Type': 'application/json',
						'Accept': 'application/json',
						'Content-Length': Buffer.byteLength(bodyStr),
						...(this.token ? { authorization: this.token } : {}),
						...extra,
					},
				},
				(res) => {
					let data = ''
					res.on('data', (c) => (data += c))
					res.on('end', () => {
						let parsed
						try { parsed = JSON.parse(data) } catch { parsed = null }
						resolve({ status: res.statusCode, body: data, json: parsed })
					})
				},
			)
			req.on('error', reject)
			req.on('timeout', () => { req.destroy(new Error('request timeout')) })
			if (bodyStr) req.write(bodyStr)
			req.end()
		})
	}

	// POST /unico/v1/system/auth/login. Default creds admin/base64("123456").
	async login(username = 'admin', password = 'MTIzNDU2') {
		this.token = null
		const r = await this.request('POST', '/unico/v1/system/auth/login',
			{ username, password }, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`login failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		this.token = r.json.data?.token
		if (!this.token) throw new Error('login returned no token')
		return this.token
	}

	// GET /unico/v1/ucenter/device-list  (no proxy headers, no token required)
	async deviceList() {
		const r = await this.request('GET', '/unico/v1/ucenter/device-list?clientType=0')
		if (!r.json || r.json.code !== 0) {
			throw new Error(`deviceList failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// GET /unico/v1/preset  (needs proxy headers + token)
	async listPresets() {
		const r = await this.request('GET', '/unico/v1/preset', null, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`listPresets failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// GET /unico/v1/ucenter/screen/normal-screen?projectId=defaultProject-vx
	// No proxy header / no token — returns screens with guids.
	async listScreens(projectId = 'defaultProject-vx') {
		const r = await this.request(
			'GET',
			`/unico/v1/ucenter/screen/normal-screen?projectId=${encodeURIComponent(projectId)}`,
		)
		if (!r.json || r.json.code !== 0) {
			throw new Error(`listScreens failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// POST /unico/v1/ucenter/screen/ftb  — no proxy header, no token.
	// screenGuids: string[]  |  enable: 0|1  |  time: ms (fade duration)
	async ftb(screenGuids, enable, time = 700) {
		const body = {
			ftb: { enable: enable ? 1 : 0, time },
			screenGuidList: screenGuids,
		}
		const r = await this.request('POST', '/unico/v1/ucenter/screen/ftb', body)
		if (!r.json || r.json.code !== 0) {
			throw new Error(`ftb failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// POST /unico/v1/ucenter/screen/freeze — no proxy header, no token.
	async freeze(screenGuids, enable) {
		const body = { freeze: enable ? 1 : 0, screenGuidList: screenGuids }
		const r = await this.request('POST', '/unico/v1/ucenter/screen/freeze', body)
		if (!r.json || r.json.code !== 0) {
			throw new Error(`freeze failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// PUT /unico/v1/node/standby-mode — needs proxy headers + token.
	// Body: { nodeId, enable: 0|1 }. Same call the Unico web UI makes from its
	// "Standby Mode" switch. Standby blacks out the output until it is exited.
	async standby(enable, nodeId = 1) {
		const body = { nodeId, enable: enable ? 1 : 0 }
		const r = await this.request('PUT', '/unico/v1/node/standby-mode', body, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`standby failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// GET /unico/v1/node/detail?nodeId=1 — needs proxy headers + token. Read-only.
	// data.status === 35 means the device is in standby mode (web UI's isStandby).
	async nodeDetail(nodeId = 1) {
		const r = await this.request('GET', `/unico/v1/node/detail?nodeId=${nodeId}`, null, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`nodeDetail failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data ?? {}
	}

	// GET /unico/v1/screen/list-detail — needs proxy headers + token. Read-only.
	// One entry per screen: guid, general.name, ftb.enable (0|1), freeze (0|1),
	// pgmEdit, adjustment.brightness {ratio, ratioScale}. Same list the web UI
	// loads to draw its screen editor, so it reflects changes made anywhere.
	async screenDetails() {
		const r = await this.request('GET', '/unico/v1/screen/list-detail', null, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`screenDetails failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// GET /unico/v1/layers/list-detail — needs proxy headers + token. Read-only.
	// Each layer: layerId, general.name, enable (0|1), source.general {sourceType, sourceId},
	// layerIdObj {screenGuid, sceneType (PGM 2 / PVW 4), type (2 = normal layer), id}.
	async listLayers() {
		const r = await this.request('GET', '/unico/v1/layers/list-detail', null, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`listLayers failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// GET /unico/v1/interface/list-detail — needs proxy headers + token. Read-only.
	// All connectors; video inputs have auxiliaryInfo.connectorInfo.interfaceType === 2.
	async listInterfaces() {
		const r = await this.request('GET', '/unico/v1/interface/list-detail', null, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`listInterfaces failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json.data?.list ?? []
	}

	// PUT /unico/v1/ucenter/layers/switch — layer on/off. Body: [{ layerId, enable, sn }].
	// Same call the web UI's layer on/off switch makes.
	async layerSwitch(sn, layerId, enable) {
		const body = [{ layerId, enable: enable ? 1 : 0, sn }]
		const r = await this.request('PUT', '/unico/v1/ucenter/layers/switch', body, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`layerSwitch failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// PUT /unico/v1/layers/source — put an input on a layer.
	// Body: [{ sn, layerId, source: { general: { sourceId, sourceType: 2 } } }]
	// (sourceType 2 = input interface; sourceId = interfaceId). Same body the
	// web UI sends when a source is dropped on a layer.
	async layerSource(sn, layerId, sourceId) {
		const body = [{ sn, layerId, source: { general: { sourceId, sourceType: SOURCE_TYPE_INPUT } } }]
		const r = await this.request('PUT', '/unico/v1/layers/source', body, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`layerSource failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// POST /unico/v1/ucenter/screen/take — preview to program (the web UI's TAKE button).
	// screens: [{ screenId, screenGuid, screenName }]; effect: { type: 0 cut | 1 fade, time: ms }.
	async take(screens, effect) {
		const body = screens.map((s) => ({
			...s,
			direction: 0, // PVW -> PGM
			effectSelect: 1, // use the effect given here
			switchEffect: effect,
			swapEnable: 0,
		}))
		const r = await this.request('POST', '/unico/v1/ucenter/screen/take', body, this.proxyHeaders())
		if (!r.json || r.json.code !== 0) {
			throw new Error(`take failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// POST /unico/v1/ucenter/cabinet/brightness — no proxy header, no token.
	// percent: 0..100  (mapped to ratio 0..10000)
	async setBrightness(screenGuids, percent) {
		const ratio = Math.max(0, Math.min(10000, Math.round(percent * 100)))
		const body = {
			brightness: { ratio, ratioScale: 10000, nitType: 0 },
			guidList: screenGuids,
		}
		const r = await this.request('POST', '/unico/v1/ucenter/cabinet/brightness', body)
		if (!r.json || r.json.code !== 0) {
			throw new Error(`setBrightness failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}

	// POST /unico/v1/ucenter/preset/apply — SN is in body, no proxy header needed.
	// Recall a preset. `preset` must have .guid; other fields (.serial,
	// .sourceRegion, .currentRegion, .switchEffect) come from listPresets() output.
	async applyPreset(sn, preset) {
		// The device apply command wants a *targetRegion*. Empirically:
		//   sourceRegion works reliably; currentRegion can be 0 (unassigned) which fails.
		const targetRegion = preset.targetRegion ?? preset.sourceRegion ?? preset.currentRegion ?? 2
		const body = [
			{
				sn,
				data: {
					presetId: preset.guid,
					serial: preset.serial ?? 1,
					targetRegion,
					auxiliary: {
						keyFrame: { enable: 1 },
						switchEffect: preset.switchEffect ?? { type: 0, time: 500 },
						swapEnable: 1,
						effect: { enable: 1 },
					},
				},
			},
		]
		const r = await this.request('POST', '/unico/v1/ucenter/preset/apply', body)
		if (!r.json || r.json.code !== 0) {
			throw new Error(`applyPreset failed: HTTP ${r.status} body=${r.body?.substring(0, 200)}`)
		}
		return r.json
	}
}
