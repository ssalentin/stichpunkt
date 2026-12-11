import { fail, redirect } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { collectionWriteEnabled, collectionWriteRefusal } from '#lib/server/collection-write';
import { PROPERTY_TYPES } from '#lib/server/collections';
import { MdwikiError } from '#lib/server/errors';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	const databases = getCollections().list();
	return {
		databases,
		canEdit: collectionWriteEnabled(),
		propertyTypes: PROPERTY_TYPES.filter((t) => t !== 'title' && t !== 'rollup')
	};
};

export const actions: Actions = {
	create: async ({ request }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		const icon = String(form.get('icon') ?? '').trim() || undefined;
		const titleName = String(form.get('title_name') ?? 'Title').trim() || 'Title';
		const extraNames = form.getAll('prop_name').map((v) => String(v).trim());
		const extraTypes = form.getAll('prop_type').map((v) => String(v).trim());
		const extraOptions = form.getAll('prop_options').map((v) => String(v));
		const extraTargets = form.getAll('prop_target').map((v) => String(v).trim());

		const properties: Record<string, unknown>[] = [{ name: titleName, type: 'title' }];
		for (let i = 0; i < extraNames.length; i++) {
			const propName = extraNames[i];
			if (!propName) continue;
			const propType = extraTypes[i] || 'text';
			const entry: Record<string, unknown> = { name: propName, type: propType };
			if (propType === 'select' || propType === 'multi_select') {
				const opts = (extraOptions[i] ?? '')
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean);
				if (opts.length) entry.options = opts;
			} else if (propType === 'relation') {
				entry.config = { target_collection_id: extraTargets[i] ?? '' };
			}
			properties.push(entry);
		}
		let createdId = '';
		try {
			createdId = getCollections().create({ name, icon, properties }).id;
		} catch (e) {
			if (e instanceof MdwikiError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, `/databases/${encodeURIComponent(createdId)}`);
	}
};
