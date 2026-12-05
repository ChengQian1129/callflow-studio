"""Select capture-backed descriptions using a single structured model response."""

MESSAGE_VERSION = 'capture-verified-fact-selection/1'
RETRY_SCOPE_VERSION = 'capture-verified-fact-selection/2'
VERSION = 'capture-verified-fact-selection/3'
VERSIONS = (MESSAGE_VERSION, RETRY_SCOPE_VERSION, VERSION)
MAX_NOTES = 12
PROMPT = (
    'Select the few verified signaling events that best explain this flow. '
    'The facts are listed in capture order as [fact number, verified title]. '
    'Choose outcomes and meaningful transitions before routine exchanges. '
    'Use diagram placement for decisive events and details for supporting context. '
    'Return only fact numbers from the input and their placement. '
    'Do not supply text, references, or inferred findings. Return no notes if none add value. '
    'Use JSON in the form {"notes": [{"fact": 1, "display": "diagram"}]}.'
)


def model_facts(context):
    facts = context['verifiedFacts']
    covered = {fact['anchor'] for fact in facts if fact.get('alreadyDescribed')}
    return {fact['fact']: fact for fact in sorted(facts, key=lambda fact: fact['anchor'])
            if fact['anchor'] not in covered and _fits_draft(fact)}


def _fits_draft(fact):
    return all(isinstance(value, str) and 0 < len(value) <= limit and value.strip()
               and '\n' not in value and '\r' not in value
               for value, limit in ((fact['title'], 65), (fact['statement'], 350)))


def model_input(context):
    return [[number, fact['title']] for number, fact in model_facts(context).items()]


def restore_notes(context, response):
    """Resolve the model's choices to locally verified claims and observation numbers."""
    if not isinstance(response, dict) or set(response) != {'notes'}:
        raise ValueError('invalid verified description response')
    selections = response['notes']
    if not isinstance(selections, list) or len(selections) > MAX_NOTES:
        raise ValueError('invalid verified description count')
    eligible = model_facts(context)
    chosen = {}
    for selection in selections:
        if not isinstance(selection, dict) or set(selection) != {'fact', 'display'}:
            raise ValueError('invalid verified description selection')
        number, display = selection['fact'], selection['display']
        if type(number) is not int or number not in eligible or display not in ('diagram', 'details'):
            raise ValueError('unknown fact or placement')
        fact = eligible[number]
        anchor = fact['anchor']
        if anchor in chosen:
            raise ValueError('multiple descriptions at one anchor')
        chosen[anchor] = {'fact': number, 'anchor': anchor, 'evidence': fact['evidence'],
                          'title': fact['title'], 'text': fact['statement'], 'display': display}
    return {'notes': [chosen[anchor] for anchor in sorted(chosen)]}
