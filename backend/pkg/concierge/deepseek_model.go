package concierge

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"log"
	"os"
	"strings"
	"time"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/contrib/googleadk"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/model/openaimodel"
	"google.golang.org/genai"
)

const (
	deepSeekModel   = "deepseek-flash"
	deepSeekBaseURL = "https://api.deepseek.com"
)

// ModelName remains the Temporal registry key for both modes. The provider's
// request uses deepSeekModel, independent of the name stored in the workflow.
func NewResilientModelFactory() googleadk.ModelFactory {
	return func(ctx context.Context, name string) (model.LLM, error) {
		if strings.EqualFold(os.Getenv("OFFLINE_MODE"), "true") {
			return &demoResilientLLM{name: name}, nil
		}
		key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY"))
		if key == "" {
			return nil, errors.New("DeepSeek live mode requires DEEPSEEK_API_KEY")
		}
		return newDeepSeekModel(ctx, deepSeekBaseURL, key)
	}
}

func newDeepSeekModel(ctx context.Context, baseURL, key string) (model.LLM, error) {
	llm, err := openaimodel.NewModel(ctx, deepSeekModel, &openaimodel.ClientConfig{
		APIKey:  key,
		BaseURL: baseURL,
		API:     openaimodel.APIChatCompletions,
		Options: []option.RequestOption{
			option.WithJSONSet("thinking.type", "disabled"),
			option.WithMaxRetries(0),
			option.WithRequestTimeout(40 * time.Second),
		},
	})
	if err != nil {
		return nil, fmt.Errorf("create DeepSeek Chat Completions client: %w", err)
	}
	return &observedDeepSeekModel{LLM: llm}, nil
}

type observedDeepSeekModel struct {
	model.LLM
}

func (m *observedDeepSeekModel) GenerateContent(ctx context.Context, request *model.LLMRequest, stream bool) iter.Seq2[*model.LLMResponse, error] {
	return func(yield func(*model.LLMResponse, error) bool) {
		started := time.Now()
		var usage *genai.GenerateContentResponseUsageMetadata
		var completionID string
		var tools []string
		status := "no_response"
		var workflowID, runID, activityID string
		var attempt int32
		if activity.IsActivity(ctx) {
			info := activity.GetInfo(ctx)
			workflowID, runID, activityID = info.WorkflowExecution.ID, info.WorkflowExecution.RunID, info.ActivityID
			attempt = info.Attempt
		}
		defer func() {
			var input, output, cached, total int32
			if usage != nil {
				input, output, cached, total = usage.PromptTokenCount, usage.CandidatesTokenCount, usage.CachedContentTokenCount, usage.TotalTokenCount
			}
			log.Printf("deepseek_usage workflow=%q run=%q activity=%q attempt=%d model=%s response=%q status=%s elapsed_ms=%d usage_present=%t input=%d cached=%d output=%d total=%d tools=%q fallback=false",
				workflowID, runID, activityID, attempt, deepSeekModel, completionID, status, time.Since(started).Milliseconds(), usage != nil, input, cached, output, total, tools)
		}()
		// ADK gives the request the Temporal model registry key. Chat
		// Completions prioritizes that field over the client default.
		providerRequest := *request
		providerRequest.Model = m.LLM.Name()
		for response, err := range m.LLM.GenerateContent(ctx, &providerRequest, stream) {
			if err != nil {
				status = "provider_error"
				// SDK errors can hold request headers and response bodies. Only
				// relay a status or error class to Temporal and the host.
				var apiError *openai.Error
				if errors.As(err, &apiError) {
					status = fmt.Sprintf("http_%d", apiError.StatusCode)
					yield(nil, fmt.Errorf("DeepSeek Chat Completions returned HTTP %d", apiError.StatusCode))
				} else {
					yield(nil, fmt.Errorf("DeepSeek Chat Completions failed (%T)", err))
				}
				return
			}
			if response != nil {
				status = "ok"
				if response.ErrorCode != "" {
					status = "response_error"
				}
				if id, ok := response.CustomMetadata["openai_response_id"].(string); ok {
					completionID = id
				}
				if response.UsageMetadata != nil {
					usage = response.UsageMetadata
				}
				if response.Content != nil && !response.Partial {
					for _, part := range response.Content.Parts {
						if part != nil && part.FunctionCall != nil {
							tools = append(tools, part.FunctionCall.Name)
						}
					}
				}
			}
			if !yield(response, nil) {
				return
			}
		}
	}
}
