const ALLOWED_CATEGORIES = [
  'Garbage and Waste',
  'Broken Benches',
  'Damaged Playground Equipment',
  'Streetlight Problems',
  'Water Supply Problems',
  'Damaged Walking Paths',
  'Garden Maintenance',
  'Other'
];

const ALLOWED_STATUSES = [
  'Submitted',
  'Under Review',
  'In Progress',
  'Resolved',
  'Rejected'
];

const ALLOWED_PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];

const ALLOWED_SUPPORT_CATEGORIES = [
  'Complaint Follow-up',
  'Location / Park Request',
  'Account Help',
  'Technical Issue',
  'Feedback'
];

const ALLOWED_SUPPORT_STATUSES = ['Open', 'In Review', 'Resolved'];

const CATEGORY_KEYWORDS = {
  'Garbage and Waste': ['garbage', 'trash', 'waste', 'bin', 'litter', 'dump', 'smell', 'plastic', 'rubbish', 'overflow'],
  'Broken Benches': ['bench', 'seat', 'wooden', 'slat', 'chair', 'sit', 'seating'],
  'Damaged Playground Equipment': ['swing', 'slide', 'seesaw', 'playground', 'kids', 'play area', 'monkey bars', 'rust', 'chain'],
  'Streetlight Problems': ['light', 'lamp', 'streetlight', 'bulb', 'dark', 'pole', 'wiring', 'flicker', 'night'],
  'Water Supply Problems': ['water', 'leak', 'pipe', 'tap', 'fountain', 'puddle', 'flood', 'sprinkler', 'drain', 'valve'],
  'Damaged Walking Paths': ['path', 'walkway', 'pavement', 'tile', 'crack', 'pothole', 'trip', 'footpath', 'jogging', 'track'],
  'Garden Maintenance': ['grass', 'weed', 'tree', 'plant', 'lawn', 'bush', 'hedge', 'flower', 'trim', 'overgrown', 'garden']
};

function suggestCategoryAndPriority(title, description) {
  const text = `${title} ${description}`.toLowerCase();
  let bestCategory = 'Other';
  let bestScore = 0;
  let bestMatches = [];

  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    const matches = keywords.filter((kw) => text.includes(kw));
    if (matches.length > bestScore) {
      bestScore = matches.length;
      bestCategory = category;
      bestMatches = matches;
    }
  }

  let suggestedPriority = 'Medium';
  if (/(urgent|danger|unsafe|injury|electric|exposed wire|child|broken glass|snapped|flood)/.test(text)) {
    suggestedPriority = 'Urgent';
  } else if (/(overflow|dark|leak|broken|crack|hazard|blocked)/.test(text)) {
    suggestedPriority = 'High';
  } else if (/(trim|minor|paint|small|fade)/.test(text)) {
    suggestedPriority = 'Low';
  }

  const confidence = bestScore === 0 ? 0.25 : Math.min(0.95, 0.45 + bestScore * 0.15);

  return {
    suggestedCategory: bestCategory,
    suggestedPriority,
    confidence: Number(confidence.toFixed(2)),
    matchedKeywords: bestMatches,
    method: 'keyword-classifier'
  };
}

module.exports = {
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_CATEGORIES,
  ALLOWED_SUPPORT_STATUSES,
  CATEGORY_KEYWORDS,
  suggestCategoryAndPriority
};
