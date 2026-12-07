/**
 * The answer check LongMemEval scores with (src/evaluation/evaluate_qa.py),
 * its prompts word for word. The paper asks GPT-4o; this run asks a Claude
 * model, named in the provenance, so scores sit beside published ones with
 * that difference stated.
 */
const PLAIN =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.";
const TEMPORAL =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.";
const UPDATE =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.";
const PREFERENCE =
  "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.";
const ABSTENTION =
  "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.";

/** Python str.format with positional {} slots, as the script fills them. */
const fill = (template: string, ...values: string[]) => {
  let i = 0;
  return template.replace(/\{\}/g, () => values[i++] ?? "");
};

export function checkPrompt(
  type: string,
  question: string,
  answer: string,
  response: string,
  abstention: boolean,
): string {
  if (abstention) return fill(ABSTENTION, question, answer, response);
  if (["single-session-user", "single-session-assistant", "multi-session"].includes(type))
    return fill(PLAIN, question, answer, response);
  if (type === "temporal-reasoning") return fill(TEMPORAL, question, answer, response);
  if (type === "knowledge-update") return fill(UPDATE, question, answer, response);
  if (type === "single-session-preference") return fill(PREFERENCE, question, answer, response);
  throw new Error(`No answer check for type ${type}.`);
}

/** The script counts a label as correct when "yes" is in the reply, lowercased. */
export const isYes = (reply: string) => reply.toLowerCase().includes("yes");

/** One judge grade flips about 1 in 9 answers between runs, so each answer is graded this many times. */
export const GRADES = 3;

/** Right when most of the grades say yes. */
export const majority = (replies: string[]) => replies.filter(isYes).length * 2 > replies.length;
