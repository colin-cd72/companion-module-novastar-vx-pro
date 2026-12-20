// Upgrade scripts for saved buttons. Companion runs each script once per
// connection, in order, and never again.

const DEVICE_ACTIONS = ['recall_preset', 'freeze', 'set_brightness', 'standby', 'ftb', 'layer_enable', 'layer_source', 'take']
const DEVICE_FEEDBACKS = ['ftb_active', 'freeze_active', 'standby_active', 'preset_active', 'layer_enabled', 'layer_source']
const SCREEN_FEEDBACKS = ['ftb_active', 'freeze_active']

// Multi-device support: actions and feedbacks got a Device option, and FTB /
// Freeze feedbacks a Screen option. Saved buttons without them keep doing what
// they did before: Device = default device, Screen = any screen.
function addDeviceAndScreenOptions(_context, props) {
	const updatedActions = []
	for (const action of props.actions) {
		if (DEVICE_ACTIONS.includes(action.actionId) && action.options.device === undefined) {
			action.options.device = ''
			updatedActions.push(action)
		}
	}
	const updatedFeedbacks = []
	for (const feedback of props.feedbacks) {
		let changed = false
		if (DEVICE_FEEDBACKS.includes(feedback.feedbackId) && feedback.options.device === undefined) {
			feedback.options.device = ''
			changed = true
		}
		if (SCREEN_FEEDBACKS.includes(feedback.feedbackId) && feedback.options.screen === undefined) {
			feedback.options.screen = '*'
			changed = true
		}
		if (changed) updatedFeedbacks.push(feedback)
	}
	return { updatedConfig: null, updatedActions, updatedFeedbacks }
}

export const upgradeScripts = [addDeviceAndScreenOptions]
