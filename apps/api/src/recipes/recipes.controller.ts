import {
  ImportRecipeSchema,
  TeachRecipeSchema,
  TryRecipeSchema,
  type ImportRecipeRequest,
  type RecipeDetailView,
  type RecipeSummaryView,
  type TeachRecipeRequest,
  type TeachStartedView,
  type TryRecipeRequest,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, Param, Post } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { RecipesService } from "./recipes.service";

@Controller()
export class RecipesController {
  constructor(private readonly recipes: RecipesService) {}

  @Get("recipes")
  recipesList(@CurrentUser() user: AuthenticatedUser): Promise<RecipeSummaryView[]> {
    return this.recipes.list(user.userId);
  }

  /** M74-T6c2: a recipe by its acronym. */
  @Get("recipes/:acronym")
  recipe(@CurrentUser() user: AuthenticatedUser, @Param("acronym") acronym: string): Promise<RecipeDetailView> {
    return this.recipes.get(user.userId, acronym);
  }

  /** M11-T3: the agent's fix for the broken latest version becomes the next version. */
  @Post("recipes/:acronym/fix")
  @HttpCode(200)
  approveFix(@CurrentUser() user: AuthenticatedUser, @Param("acronym") acronym: string): Promise<RecipeDetailView> {
    return this.recipes.approveFix(user.userId, acronym);
  }

  /** Try: a dry run that reads the list with the latest version and changes nothing; the run page has what it read. */
  @Post("recipes/:acronym/try")
  try(
    @CurrentUser() user: AuthenticatedUser,
    @Param("acronym") acronym: string,
    @Body(new ZodBodyPipe(TryRecipeSchema)) body: TryRecipeRequest,
  ): Promise<TeachStartedView> {
    return this.recipes.try(user.userId, acronym, body);
  }

  @Delete("recipes/:acronym/fix")
  discardFix(@CurrentUser() user: AuthenticatedUser, @Param("acronym") acronym: string): Promise<RecipeDetailView> {
    return this.recipes.discardFix(user.userId, acronym);
  }

  @Post("recipes")
  import(@CurrentUser() user: AuthenticatedUser, @Body(new ZodBodyPipe(ImportRecipeSchema)) body: ImportRecipeRequest): Promise<RecipeDetailView> {
    return this.recipes.import(user.userId, body);
  }

  @Post("recipes/teach")
  teach(@CurrentUser() user: AuthenticatedUser, @Body(new ZodBodyPipe(TeachRecipeSchema)) body: TeachRecipeRequest): Promise<TeachStartedView> {
    return this.recipes.teach(user.userId, body);
  }
}
